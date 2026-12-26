"""
[INPUT]: Chrome 生产包。临时播放器页面与只接收测试视频的回环服务。
[OUTPUT]: 验证双轨、时间跳转、设置、拖动、剪藏与关停恢复。禁止发往日用书库。
[POS]: 在独立 Chromium 通过真实内容脚本和后台验证 YouTube 操作。
[PROTOCOL]: Update this header on change, then check AGENTS.md
"""
import json
import re
from argparse import ArgumentParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from playwright.sync_api import sync_playwright, expect
from reading_e2e import set_settings, TOKEN

VIDEO = "https://www.youtube.com/watch?v=SiPTest0001"
MEDIA = "/api/ext/media/transcribe-url"
PAGE = """<!doctype html><meta charset="utf-8"><title>Learning by watching - YouTube</title>
<style>body{margin:0;background:#202329}#movie_player{width:100vw;height:100vh;position:relative;
overflow:hidden;background:radial-gradient(ellipse at 40% 35%,#697b8f,#32393c 60%,#101316)}
.ytp-right-controls{position:absolute;bottom:10px;right:32px;display:flex;align-items:center;gap:20px;color:white;font:16px system-ui}
</style><div id="movie_player"><video class="html5-main-video"></video>
<div class="ytp-right-controls"><span>CC</span><span>⚙</span></div></div>
<script>
document.querySelector("video").currentTime=89;
</script>"""

def run(extension, evidence):
    evidence.mkdir(parents=True,exist_ok=True)
    clips = []
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            self.do_POST()

        def do_POST(self):
            data = json.loads(self.rfile.read(int(self.headers.get("Content-Length",0))) or "{}")
            response = {"ok":True,"protocolVersion":4,"app":"Sip fixture","token":TOKEN}
            if self.path == MEDIA or self.path == "/api/clip/ingest":
                clips.append((self.path,data))
                if len(clips) > 1:
                    response["episodeId"]="fixture-episode"
            if self.path == "/api/ext/translate":
                response.update(engine="fixture", translations=["有时，他们想要更深层的东西。" for _ in data["texts"]])
            self.send_response(200)
            self.send_header("Content-Type","application/json")
            self.end_headers()
            self.wfile.write(json.dumps(response).encode())

    server=ThreadingHTTPServer(("127.0.0.1",0),Handler)
    Thread(target=server.serve_forever,daemon=True).start()
    try:
        with TemporaryDirectory() as profile, sync_playwright() as pw:
            context=pw.chromium.launch_persistent_context(profile,channel="chromium",headless=True,
                viewport={"width":1050,"height":590},ignore_default_args=["--disable-extensions"],
                args=[f"--disable-extensions-except={extension}",f"--load-extension={extension}"])
            worker=context.service_workers[0] if context.service_workers else context.wait_for_event("serviceworker")
            set_settings(worker,"http://127.0.0.1:"+str(server.server_port),webHighlightsEnabled=False)
            page=context.pages[0]
            page.set_default_timeout(4000)
            page.route("https://www.youtube.com/**",lambda route:route.fulfill(body=PAGE,content_type="text/html"))
            page.goto(VIDEO+"&list=test&t=89s")
            button=page.locator(".sip-yt-entry")
            expect(button).to_be_visible()
            def track(text,lang="lang=en",video="SiPTest0001",duration=4000):
                page.evaluate("""([text,lang,video,duration])=>window.postMessage({source:"sip-yt-hook",
                type:"TIMEDTEXT",url:"https://www.youtube.com/api/timedtext?v="+video+"&"+lang,
                body:JSON.stringify({events:[{tStartMs:89000,dDurationMs:duration,segs:[{utf8:text}]}]})},"*")""",
                [text,lang,video,duration])
            en=page.locator(".sip-yt-en")
            zh=page.locator(".sip-yt-zh")
            track("Sometimes they actually want something a little deeper, you know. And figuring out that thing that they want is fairly hard. So sometimes we miss it, and I think this is a place where competition helps.",duration=12000)
            expect(en).to_contain_text("Sometimes")
            assert len(en.inner_text()) <= 56, en.inner_text()
            expect(zh).to_be_visible()
            page.screenshot(path=evidence/"short.png")
            page.evaluate("document.querySelector('video').currentTime=99.8")
            expect(en).to_contain_text("competition")
            page.evaluate("document.querySelector('video').currentTime=89")
            track("Look for the details.")
            track("注意细节。","lang=en&tlang=zh-Hans")
            expect(zh).to_have_text("注意细节。")
            track("Wrong video",video="SiPTest0002")
            expect(en).to_have_text("Look for the details.")
            settings_panel = page.locator(".sip-yt-settings")
            button.click()
            expect(settings_panel).to_be_visible()
            page.screenshot(path=evidence/"settings.png")
            # 键盘贯穿封闭影子树，避免依赖页面脚本访问内部设置。
            for _ in range(7):
                page.keyboard.press("Tab")
            page.keyboard.press("Enter")
            expect(en).to_have_css("font-family", re.compile(".*WenKai.*"))
            page.keyboard.press("Tab")
            page.keyboard.press("ArrowRight")
            expect(en).to_have_css("font-size","21px")
            page.keyboard.press("Escape")
            expect(settings_panel).to_be_hidden()
            en.hover()
            grip=page.locator(".sip-yt-grip")
            box=grip.bounding_box()
            y=en.bounding_box()["y"]
            page.mouse.move(box["x"]+20,box["y"]+8)
            page.mouse.down()
            page.mouse.move(box["x"]-60,box["y"]-122,steps=16)
            page.mouse.up()
            assert en.bounding_box()["y"] < y-95
            page.screenshot(path=evidence/"dragged.png")
            clip=page.get_by_role("button",name="剪藏",exact=True)
            en.hover()
            clip.click()
            page.wait_for_timeout(300)
            assert clips == [(MEDIA,{"url":VIDEO,"autoTranscribe":False})],clips
            page.screenshot(path=evidence/"failure.png")
            en.hover()
            clip.click()
            page.wait_for_timeout(260)
            en.hover()
            clip.click()
            page.wait_for_timeout(200)
            assert len(clips)==2,clips
            page.screenshot(path=evidence/"saved.png")
            page.reload()
            expect(button).to_be_visible()
            track("A new start.")
            expect(en).to_have_css("font-size","21px")
            assert en.bounding_box()["y"] < y-95
            page.set_viewport_size({"width":510,"height":310})
            button.click()
            page.screenshot(path=evidence/"small.png")
            page.keyboard.press("Escape")
            expect(settings_panel).to_be_hidden()
            page.evaluate("history.pushState(null,'','/watch?v=SiPTest0002'); window.dispatchEvent(new Event('yt-navigate-finish'))")
            expect(en).to_have_count(0)
            track("New episode",video="SiPTest0002")
            expect(en).to_have_text("New episode")
            context.close()
            print("PASS: short captions, seeks, dual tracks, position, font, video receipt, retry, navigation")
    finally:
        server.shutdown()
        server.server_close()

if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("--extension",type=Path,required=True)
    parser.add_argument("--evidence",type=Path,required=True)
    args=parser.parse_args()
    run(args.extension.resolve(),args.evidence)
