//! [INPUT]: NSH 应用缓存目录、封面原址和 Image 写入的磁盘缓存。
//! [OUTPUT]: 只向桌面视图返回允许复用的封面。未命中时返回空值。
//! [POS]: 在阻塞线程读取图片。过期副本先展示。NSH 在后台校验原图。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use base64::{Engine, engine::general_purpose::STANDARD};
use image::{ImageDecoder, ImageFormat, ImageReader, Limits, codecs::jpeg::JpegEncoder};
use nsh_core::{
    access::Access,
    image::{
        DEFAULT_DISK_CACHE_SIZE, DiskCache,
        loader::{self, Context, Location},
    },
};
use std::{io::Cursor, path::Path, sync::Arc};

pub(super) fn dispatch(
    root: Option<&Path>,
    body: &str,
    access: &Arc<Access>,
) -> anyhow::Result<String> {
    #[derive(serde::Deserialize)]
    struct Request {
        url: String,
    }
    let request: Request = serde_json::from_str(body)?;
    let uri = root.and_then(|root| cached(root, &request.url, access));
    Ok(serde_json::to_string(&uri)?)
}

fn cached(root: &Path, url: &str, access: &Arc<Access>) -> Option<String> {
    if url.len() > 4096 || !(url.starts_with("https://") || url.starts_with("http://")) {
        return None;
    }
    let path = root.join("images");
    if path.is_symlink() {
        return None;
    }
    let cache = DiskCache::open(path, DEFAULT_DISK_CACHE_SIZE)?;
    // 未过期直接读。过期时只接受 NSH 允许离线展示的副本。
    let url = access.media_url(url, None, None)?;
    let mut stale = false;
    let data = cache
        .load(&url, access, |_| {
            stale = true;
            Err(String::new())
        })
        .ok()?;
    let uri = preview(data.bytes())?;
    if stale {
        revalidate(cache, url.into_owned(), access.clone());
    }
    Some(uri)
}

// 校验只用空闲名额，不给长列表积压下载。失败时仍显示已交付的副本。
fn revalidate(cache: DiskCache, url: String, access: Arc<Access>) {
    static UPDATES: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        return;
    };
    let Ok(slot) = UPDATES.try_acquire() else {
        return;
    };
    runtime.spawn_blocking(move || {
        let _slot = slot;
        let ctx = Context {
            disk: Some(cache),
            access,
            ..Default::default()
        };
        let _ = loader::read_now(&Location::Url(url), &ctx);
    });
}

fn preview(bytes: &[u8]) -> Option<String> {
    if bytes.len() > 8 << 20 {
        return None;
    }
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    let mime = match reader.format()? {
        ImageFormat::Jpeg => "jpeg",
        ImageFormat::Png => "png",
        ImageFormat::WebP => "webp",
        _ => return None,
    };
    let mut limits = Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(64 << 20);
    reader.limits(limits.clone());
    let mut decoder = reader.into_decoder().ok()?;
    let size = decoder.total_bytes();
    limits.reserve(size).ok()?;
    if bytes.len() <= 192 * 1024 && size <= 4 << 20 {
        return Some(format!(
            "data:image/{mime};base64,{}",
            STANDARD.encode(bytes)
        ));
    }
    // 大图串行缩小，避免把原图复制进界面和每一行的状态。
    static LARGE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = LARGE.lock().ok()?;
    decoder.set_limits(limits).ok()?;
    let image = image::DynamicImage::from_decoder(decoder).ok()?;
    let compact = image.thumbnail(640, 640).into_rgb8();
    let mut jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpeg, 83)
        .encode_image(&compact)
        .ok()?;
    Some(format!("data:image/jpeg;base64,{}", STANDARD.encode(jpeg)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use nsh_core::image::{CacheHeaders, Fetched};

    const URL: &str = "https://example.org/show.jpg";

    #[test]
    fn reopens_native_cache_without_network_and_respects_policy() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let access = Arc::new(Access::default());
        let mut jpeg = Vec::new();
        JpegEncoder::new(&mut jpeg)
            .encode_image(&image::RgbImage::new(64, 64))
            .unwrap();
        for (policy, expected) in [
            ("max-age=3600", true),
            ("max-age=0", true),
            ("no-store", false),
            ("no-cache", false),
            ("must-revalidate, max-age=0", false),
        ] {
            let cache = DiskCache::open(root.join("images"), DEFAULT_DISK_CACHE_SIZE).unwrap();
            let headers = CacheHeaders::from_pairs([("cache-control", policy)]);
            cache
                .complete(
                    URL,
                    &Access::default(),
                    Ok(Fetched::new(200, headers, jpeg.clone())),
                )
                .unwrap();
            drop(cache);
            let reply = dispatch(
                Some(root),
                &serde_json::json!({"url": URL}).to_string(),
                &access,
            )
            .unwrap();
            let uri: Option<String> = serde_json::from_str(&reply).unwrap();
            assert_eq!(
                uri,
                expected.then(|| format!("data:image/jpeg;base64,{}", STANDARD.encode(&jpeg)))
            );
            assert!(cached(root, "https://example.org/other.jpg", &access).is_none());
        }
    }

    #[test]
    fn bounds_large_art_and_rejects_non_images() {
        assert!(preview(b"<html>not a cover").is_none());
        let mut bytes = Cursor::new(vec![]);
        image::RgbImage::new(1600, 1200)
            .write_to(&mut bytes, ImageFormat::Png)
            .unwrap();
        let uri = preview(bytes.get_ref()).unwrap();
        let jpg = STANDARD
            .decode(uri.strip_prefix("data:image/jpeg;base64,").unwrap())
            .unwrap();
        let img = image::load_from_memory(&jpg).unwrap();
        assert_eq!((img.width(), img.height()), (640, 480));
    }
}
