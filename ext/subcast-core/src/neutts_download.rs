//! [INPUT]: 三个固定 HTTPS 地址、应用数据目录和 Mini 1 摘要。
//! [OUTPUT]: 并发测速、四段续传、故障换源和安装状态。
//! [POS]: 桌面、配对扩展和移动端共用。完整数据交给 neutts 原子安装。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use crate::neutts::{self, BYTES};
use anyhow::{Result, bail, ensure};
use reqwest::{
    StatusCode,
    blocking::{Client, Response},
    header, redirect,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    thread,
    time::{Duration, Instant},
};

const SOURCES: [&str; 3] = [
    "https://sip-models.qiaomu.ai/NeuTTS-Mini-1-2.0.1.zip?v=554a5b36",
    "https://github.com/joeseesun/sip-models/releases/download/neutts-2.0.1/NeuTTS-Mini-1.sipvoice",
    "https://sip.qiaomu.ai/models/neutts/2.0.1/NeuTTS-Mini-1.sipvoice",
];
const PART: &str = ".neutts-554a5b36.part";
const SAMPLE: u64 = 256 * 1024;
const PREFIX: &str = "6532d3749d96750550b5eda88530ff861fb3b55b73d680d837f648970096f060";
const HASHES: [&str; 4] = [
    "216bbd1b193f135fc9e50862273d86bc3818f4fa522af429e48d1d2f6c5cb13f",
    "40d20d00d0454bc633331fce850b71f450b6902a916f4bffd1e3a73864a817d3",
    "2dad4ab3d0151ff535b6be7ffc7504a97c5a5c2ec1b54050186c7937fb2173d1",
    "2061a8883bc1b697cc1382d140eec6ddba8ca8e44ba90f8c883d842010b71d55",
];
const N: usize = HASHES.len();
const LEN: u64 = BYTES / N as u64;
const _: () = assert!(LEN * N as u64 == BYTES);
struct Job {
    phase: &'static str,
    received: [u64; N],
}
static JOB: Mutex<Job> = Mutex::new(Job {
    phase: "idle",
    received: [0; N],
});
fn job() -> std::sync::MutexGuard<'static, Job> {
    JOB.lock().unwrap_or_else(|e| e.into_inner())
}

pub fn status() -> Value {
    let j = job();
    json!({"phase":j.phase,"received":j.received.iter().sum::<u64>(),"total":BYTES})
}

pub fn cancel() {
    let mut j = job();
    if j.phase == "downloading" {
        j.phase = "cancelling";
    }
}

pub fn start(data: &Path) -> Result<()> {
    ensure!(neutts::supported(), "缺少本机语音运行库");
    let mut j = job();
    if matches!(j.phase, "downloading" | "cancelling" | "verifying") {
        return Ok(());
    }
    if neutts::available(data) {
        j.phase = "done";
        j.received = [LEN; N];
        return Ok(());
    }
    let root = data.to_owned();
    *j = Job {
        phase: "downloading",
        received: [0; N],
    };
    let worker = std::thread::Builder::new()
        .name("sip-voice".into())
        .spawn(move || {
            let result = download(&root);
            let mut j = job();
            j.phase = if j.phase == "cancelling" {
                "cancelled"
            } else if result.is_ok() {
                "done"
            } else {
                "failed"
            };
        });
    if let Err(e) = worker {
        j.phase = "failed";
        return Err(e.into());
    }
    Ok(())
}

fn check_running() -> Result<()> {
    ensure!(job().phase == "downloading", "cancel");
    Ok(())
}

fn client() -> Result<Client> {
    Ok(Client::builder()
        .https_only(true)
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(24))
        .redirect(redirect::Policy::custom(|attempt| {
            let next = attempt.url();
            let github =
                attempt.previous().first().and_then(|u| u.host_str()) == Some("github.com");
            if github
                && attempt.previous().len() <= 2
                && next.scheme() == "https"
                && next.port().is_none()
                && matches!(
                    next.host_str(),
                    Some("release-assets.githubusercontent.com" | "objects.githubusercontent.com")
                )
            {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
        .build()?)
}

// 请求半开区间。拒绝 200 全包、错位字节和代理返回的压缩内容。
fn range(client: &Client, url: &str, start: u64, end: u64, timeout: u64) -> Result<Response> {
    ensure!(start < end && end <= BYTES, "range");
    let last = end - 1;
    let response = client
        .get(url)
        .header(header::ACCEPT_ENCODING, "identity")
        .header(header::RANGE, format!("bytes={start}-{last}"))
        .timeout(Duration::from_secs(timeout))
        .send()?;
    ensure!(
        response.status() == StatusCode::PARTIAL_CONTENT
            && response
                .headers()
                .get(header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                == Some(format!("bytes {start}-{last}/{BYTES}").as_str())
            && response.content_length().is_none_or(|n| n == end - start)
            && !response.headers().contains_key(header::CONTENT_ENCODING),
        "invalid range"
    );
    Ok(response)
}

// 同一段真实模型数据，计入建连、重定向和传输时间。超时的源保留为最后备选。
fn probe(client: &Client, url: &str) -> Result<Duration> {
    let start = Instant::now();
    let mut response = range(client, url, 0, SAMPLE, 8)?;
    let mut hash = Sha256::new();
    let mut buf = [0; 16384];
    let mut left = SAMPLE;
    while left > 0 {
        check_running()?;
        ensure!(start.elapsed() < Duration::from_secs(8), "timeout");
        let n = response.read(&mut buf)?;
        ensure!(n > 0 && n as u64 <= left, "sample");
        hash.update(&buf[..n]);
        left -= n as u64;
    }
    ensure!(format!("{:x}", hash.finalize()) == PREFIX, "sample");
    Ok(start.elapsed())
}

fn rank<'a>(client: &Client, urls: &[&'a str]) -> Result<Vec<&'a str>> {
    // 第一个返回正确样本的源立即开工。失败或未完成的探测不挡住快源。
    let (tx, rx) = std::sync::mpsc::channel();
    for (index, url) in urls.iter().enumerate() {
        let (client, url, tx) = (client.clone(), url.to_string(), tx.clone());
        thread::Builder::new().spawn(move || {
            let _ = tx.send((index, probe(&client, &url).is_ok()));
        })?;
    }
    drop(tx);
    let mut failed = vec![false; urls.len()];
    let mut order = urls.to_vec();
    let deadline = Instant::now() + Duration::from_secs(9);
    loop {
        check_running()?;
        if Instant::now() >= deadline {
            break;
        }
        match rx.recv_timeout(Duration::from_millis(100)) {
            Ok((index, true)) => {
                order[..=index].rotate_right(1);
                break;
            }
            Ok((index, false)) => failed[index] = true,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(_) => break,
        }
    }
    order.sort_by_key(|url| urls.iter().enumerate().any(|(i, u)| failed[i] && u == url));
    Ok(order)
}

fn piece(data: &Path, i: usize) -> PathBuf {
    if i == 0 {
        data.join(PART)
    } else {
        data.join(format!("{PART}.{i}"))
    }
}

fn saved(path: &Path) -> Result<u64> {
    match fs::metadata(path) {
        Ok(m) => Ok(m.len()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(0),
        Err(e) => Err(e.into()),
    }
}

// 单连接旧包或上次合并中断。先复制后截短，进程退出后仍能重建。
fn prepare(data: &Path) -> Result<[u64; N]> {
    fs::create_dir_all(data)?;
    let first = piece(data, 0);
    let size = saved(&first)?;
    if size > BYTES {
        fs::remove_file(&first)?;
    } else if size > LEN {
        let mut src = OpenOptions::new().read(true).write(true).open(&first)?;
        for i in 1..N {
            let from = i as u64 * LEN;
            let count = size.saturating_sub(from).min(LEN);
            let path = piece(data, i);
            if count > saved(&path)? {
                src.seek(SeekFrom::Start(from))?;
                let mut out = File::create(path)?;
                ensure!(
                    std::io::copy(&mut Read::by_ref(&mut src).take(count), &mut out)? == count,
                    "split"
                );
                out.sync_all()?;
            }
        }
        src.set_len(LEN)?;
    }
    let mut sizes = [0; N];
    for (i, slot) in sizes.iter_mut().enumerate() {
        let path = piece(data, i);
        let n = saved(&path)?;
        if n > LEN {
            fs::remove_file(path)?;
        } else {
            *slot = n;
        }
    }
    Ok(sizes)
}

fn verified(path: &Path, i: usize) -> Result<bool> {
    let mut hash = Sha256::new();
    let count = std::io::copy(&mut File::open(path)?, &mut hash)?;
    Ok(count == LEN && format!("{:x}", hash.finalize()) == HASHES[i])
}

fn fetch_piece(client: &Client, urls: &[&str], data: &Path, i: usize) -> Result<()> {
    let path = piece(data, i);
    let base = i as u64 * LEN;
    let mut buf = vec![0; 64 * 1024];
    // 先检查完整缓存，失败仅丢弃本段。网络错误保留已写字节。
    if saved(&path)? == LEN {
        if verified(&path, i)? {
            return Ok(());
        }
        fs::remove_file(&path)?;
        job().received[i] = 0;
    }
    for &url in urls {
        check_running()?;
        let mut n = saved(&path)?;
        let Ok(mut response) = range(client, url, base + n, base + LEN, 24) else {
            continue;
        };
        let mut out = OpenOptions::new().create(true).append(true).open(&path)?;
        while n < LEN {
            check_running()?;
            let Ok(k) = response.read(&mut buf) else {
                break;
            };
            if k == 0 || n + k as u64 > LEN {
                break;
            }
            out.write_all(&buf[..k])?;
            n += k as u64;
            job().received[i] = n;
        }
        if n < LEN {
            continue;
        }
        out.sync_all()?;
        drop(out);
        if verified(&path, i)? {
            return Ok(());
        }
        fs::remove_file(&path)?;
        job().received[i] = 0;
    }
    bail!("下载未完成")
}

fn transfer(data: &Path, client: &Client, sources: &[&str]) -> Result<()> {
    let sizes = prepare(data)?;
    job().received = sizes;
    let ranked = if sizes == [LEN; N] {
        sources.to_vec()
    } else {
        rank(client, sources)?
    };
    #[cfg(test)]
    eprintln!("first={:?}, offsets={sizes:?}", ranked.first());
    thread::scope(|scope| -> Result<()> {
        let mut workers = Vec::new();
        for i in 0..N {
            let urls = &ranked;
            workers.push(
                thread::Builder::new()
                    .spawn_scoped(scope, move || fetch_piece(client, urls, data, i))?,
            );
        }
        for worker in workers {
            worker
                .join()
                .map_err(|_| anyhow::anyhow!("下载线程退出"))??;
        }
        Ok(())
    })?;
    {
        let mut j = job();
        ensure!(j.phase == "downloading", "cancel");
        j.phase = "verifying";
    }
    let first = piece(data, 0);
    let mut out = OpenOptions::new().append(true).open(&first)?;
    for i in 1..N {
        let path = piece(data, i);
        ensure!(
            std::io::copy(&mut File::open(&path)?, &mut out)? == LEN,
            "merge"
        );
        out.sync_all()?;
        fs::remove_file(path)?;
    }
    Ok(())
}

fn download(data: &Path) -> Result<()> {
    transfer(data, &client()?, &SOURCES)?;
    let path = piece(data, 0);
    neutts::import_reader(data, File::open(&path)?)?;
    fs::remove_file(path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader},
        net::TcpListener,
        sync::atomic::{AtomicUsize, Ordering},
    };
    static TEST: Mutex<()> = Mutex::new(());

    #[test]
    fn boundaries_and_redirects() {
        assert_eq!(LEN * N as u64, BYTES);
        assert_eq!(SOURCES.len(), 3);
        let c = client().unwrap();
        assert!(range(&c, SOURCES[0], 3, 3, 1).is_err());
        assert!(range(&c, SOURCES[1], 0, BYTES + 1, 1).is_err());
        assert!(range(&c, "http://127.0.0.1/", 0, 1, 1).is_err());
    }

    fn serve(mut stream: std::net::TcpStream, bytes: &[u8], calls: &AtomicUsize) {
        // macOS 接受连接时继承监听套接字的非阻塞标记。完整写出模拟响应。
        stream.set_nonblocking(false).unwrap();
        stream
            .set_write_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        let lines: Vec<_> = BufReader::new(&stream)
            .lines()
            .map_while(std::result::Result::ok)
            .take_while(|line| !line.is_empty())
            .collect();
        let first = &lines[0];
        let hdr = lines
            .iter()
            .find_map(|h| h.strip_prefix("range: bytes="))
            .unwrap();
        let (a, b) = hdr.split_once('-').unwrap();
        let (start, last) = (a.parse::<usize>().unwrap(), b.parse::<usize>().unwrap());
        let bad = first.contains("/bad");
        if first.contains("/slow") && start == 0 {
            thread::sleep(Duration::from_millis(120));
        }
        if last >= SAMPLE as usize {
            calls.fetch_add(1, Ordering::Relaxed);
        }
        let expected = if bad { start + 1 } else { start };
        let header = format!(
            "HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes {expected}-{last}/{BYTES}\r\nConnection: close\r\n\r\n",
            last - start + 1
        );
        if stream.write_all(header.as_bytes()).is_ok() && !bad {
            let _ = stream.write_all(&bytes[start..=last]);
        }
    }

    // 模拟新旧断点、慢源、错位响应和返回损坏字节的源。
    #[test]
    #[ignore = "使用已授权的本机数据包测试断点及故障切换"]
    fn resume_and_failover() {
        let _lock = TEST.lock().unwrap();
        let data =
            PathBuf::from(std::env::var_os("SIP_TEST_NEUTTS_OUT").unwrap()).join("simulated");
        fs::create_dir_all(&data).unwrap();
        let bytes = fs::read(std::env::var_os("SIP_TEST_NEUTTS_PACK").unwrap()).unwrap();
        assert_eq!(bytes.len() as u64, BYTES);
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let sources = ["slow", "fast", "bad"].map(|s| format!("{base}/{s}"));
        let urls = sources.each_ref().map(String::as_str);
        let c = Client::builder().no_proxy().build().unwrap();
        let calls = AtomicUsize::new(0);
        let stop = std::sync::atomic::AtomicBool::new(false);
        for i in 1..N {
            File::create(piece(&data, i)).unwrap();
        }
        fs::write(piece(&data, 0), &bytes[..LEN as usize + 12345]).unwrap();
        fs::write(piece(&data, 2), vec![0; 100]).unwrap();
        job().phase = "downloading";
        cancel();
        assert!(check_running().is_err());
        job().phase = "downloading";
        assert_eq!(prepare(&data).unwrap(), [LEN, 12345, 100, 0]);
        thread::scope(|scope| {
            scope.spawn(|| {
                let deadline = Instant::now() + Duration::from_secs(35);
                while !stop.load(Ordering::Relaxed) && Instant::now() < deadline {
                    let Ok((stream, _)) = listener.accept() else {
                        thread::sleep(Duration::from_millis(2));
                        continue;
                    };
                    let (bytes, calls) = (&bytes, &calls);
                    scope.spawn(move || serve(stream, bytes, calls));
                }
            });
            let result = (|| -> Result<()> {
                ensure!(range(&c, urls[2], 0, 10, 2).is_err(), "错位");
                let order = rank(&c, &urls)?;
                ensure!(order[0] == urls[1], "测速顺序");
                transfer(&data, &c, &urls)
            })();
            stop.store(true, Ordering::Relaxed);
            result.unwrap();
        });
        assert_eq!(calls.load(Ordering::Relaxed), 4);
        assert_eq!(fs::read(piece(&data, 0)).unwrap(), bytes);
        for i in 1..N {
            assert!(!piece(&data, i).exists());
        }
        fs::remove_file(piece(&data, 0)).unwrap();
    }

    #[test]
    #[ignore = "真实三源、隔离目录和本机运行库"]
    fn public_resume() {
        let _lock = TEST.lock().unwrap();
        let data = PathBuf::from(std::env::var_os("SIP_TEST_NEUTTS_OUT").unwrap()).join("live");
        fs::create_dir_all(&data).unwrap();
        let client = client().unwrap();
        job().phase = "downloading";
        for url in SOURCES {
            eprintln!("{} {:?}", url, probe(&client, url));
        }
        let mut prefix = range(&client, SOURCES[2], 0, 1024 * 1024, 30).unwrap();
        std::io::copy(&mut prefix, &mut File::create(piece(&data, 0)).unwrap()).unwrap();
        job().phase = "idle";
        start(&data).unwrap();
        let deadline = Instant::now() + Duration::from_secs(1000);
        while matches!(job().phase, "downloading" | "verifying") {
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(200));
        }
        assert_eq!(status()["phase"], "done");
        assert!(neutts::installed(&data));
        assert!((0..N).all(|i| !piece(&data, i).exists()));
        let wav = neutts::synthesize(&data, "wei", "请用 ChatGPT 总结这本 PDF。").unwrap();
        assert!(wav.starts_with(b"RIFF") && wav.len() > 24044);
        fs::write(data.join("mixed.wav"), wav).unwrap();
    }
}
