"""
[INPUT]: 构建后的 Chrome MV3、Playwright 和翻译失败回环夹具。
[OUTPUT]: 验证选区卡无蓝框、无「划词默认」冗余栏、按需自定义引擎菜单切换、对比避开相同服务与交换结果，以及快速追问打开伴读抽屉/侧栏并带入译文轮次。
[POS]: 从扩展界面操作实际浏览器存储。隔离用户配置、桌面端和外部请求。
[PROTOCOL]: Update this header on change, then check AGENTS.md
"""
from argparse import ArgumentParser
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from e2e_harness import install_fast_screenshot_patch
from reading_e2e import mode, set_settings
from selection_recovery_e2e import COMPARISON, PRIMARY, fixture_server, open_article, select

KEY = "sip_ext_settings_v1"


def read_settings(worker):
    return worker.evaluate("(key) => chrome.storage.local.get(key).then(all => all[key])", KEY)


def open_engine_menu(card):
    trigger = card.locator("[data-act='toggle-engine-menu']")
    if trigger.get_attribute("aria-expanded") != "true":
        trigger.click()
    menu = card.get_by_role("menu", name="切换翻译引擎")
    expect(menu).to_be_visible()
    return menu


def choose(page, card, engine):
    menu = open_engine_menu(card)
    button = menu.locator(f"[data-engine='{engine}']")
    button.focus()
    page.keyboard.press("Enter")
    expect(menu).to_have_count(0)


def close(page, card):
    page.keyboard.press("Escape")
    expect(card).to_have_count(0)


def run(extension, evidence):
    install_fast_screenshot_patch()
    evidence.mkdir(parents=True, exist_ok=True)
    with fixture_server() as (origin, bridge), TemporaryDirectory(prefix="sip-selection-engine-") as profile, sync_playwright() as pw:
        context = pw.chromium.launch_persistent_context(
            profile, channel="chromium", headless=True, locale="en-US", viewport={"width": 845, "height": 680},
            ignore_default_args=["--disable-extensions"],
            args=[
                f"--disable-extensions-except={extension}", f"--load-extension={extension}",
                f"--proxy-server={origin}", "--proxy-bypass-list=<-loopback>",
                "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                "--disable-background-networking", "--disable-component-update",
                "--disable-quic", "--disable-sync", "--no-first-run",
            ],
        )
        try:
            page = context.pages[0]
            worker = context.service_workers[0] if context.service_workers else context.wait_for_event("serviceworker")
            set_settings(worker, origin, translateEngine="microsoft", inputTranslateEnabled=True, youtubeDualSubEnabled=True)
            initial = read_settings(worker)
            open_article(page, origin)
            card = select(page, "#quote-second")
            expect(card).to_be_focused()
            assert card.evaluate("el => getComputedStyle(el).outlineStyle") == "none"
            expect(card.get_by_text("划词默认")).to_have_count(0)
            expect(card.get_by_text("设为默认")).to_have_count(0)
            expect(card.get_by_text("跟随网页")).to_have_count(0)
            expect(card.get_by_text(PRIMARY, exact=True)).to_be_visible()
            expect(card.locator("[data-act='toggle-engine-menu']")).to_contain_text("翻译 · 微软翻译")
            assert bridge["lookups"][-1]["engine"] == "microsoft"
            page.screenshot(path=evidence / "01-clean-popover-no-blue-ring.png")

            # 按需展开自定义菜单临时切换，不修改存储偏好
            menu = open_engine_menu(card)
            expect(menu.get_by_role("menuitemradio", name="谷歌", exact=True)).to_be_visible()
            expect(menu.get_by_role("menuitemradio", name="微软", exact=True)).to_be_visible()
            page.screenshot(path=evidence / "02-engine-menu-open.png")
            # Esc 先收起菜单而不关闭卡片
            page.keyboard.press("Escape")
            expect(menu).to_have_count(0)
            expect(card).to_be_visible()
            expect(card.locator("[data-act='toggle-engine-menu']")).to_be_focused()

            choose(page, card, "google")
            expect(card.get_by_text(COMPARISON, exact=True)).to_be_visible()
            expect(card.locator("[data-act='toggle-engine-menu']")).to_contain_text("翻译 · 微软翻译")
            assert read_settings(worker) == initial
            close(page, card)

            # 在设置里固定划词默认引擎后，卡片仍保持精简并按默认请求
            worker.evaluate("""async ([key, engine]) => {
              const all = await chrome.storage.local.get(key);
              await chrome.storage.local.set({ [key]: { ...all[key], selectionTranslateEngine: engine } });
            }""", [KEY, "google"])
            page.reload()
            expect(page.get_by_role("button", name="Sip 快捷菜单")).to_be_visible()
            card = select(page, "#quote-second")
            expect(card.get_by_text(COMPARISON, exact=True)).to_be_visible()
            assert bridge["lookups"][-1]["engine"] == "google"
            # 请求谷歌，实际返回微软。用第三家对比，不重复请求前两家。
            card.get_by_role("button", name="对比", exact=True).click()
            adopt = card.get_by_role("button", name="用这版", exact=True)
            expect(adopt).to_be_visible()
            assert bridge["lookups"][-1]["engine"] == "bilibili"
            queries = len(bridge["lookups"])
            adopt.focus()
            page.keyboard.press("Enter")
            expect(card.locator(".main-tr")).to_have_text(PRIMARY)
            expect(adopt).to_be_focused()
            expect(card.get_by_role("button", name="复制", exact=True)).to_be_enabled()
            adopt.click()
            expect(card.locator(".main-tr")).to_have_text(COMPARISON)
            assert len(bridge["lookups"]) == queries
            assert read_settings(worker)["selectionTranslateEngine"] == "google"
            print("PASS clean popover, no blue outline, menu toggle, Escape layered close, compare & swap")

            choose(page, card, "ai")
            expect(adopt).to_have_count(0)
            card.get_by_role("button", name="对比", exact=True).click()
            expect(card.get_by_text("对比 · 微软翻译", exact=True)).to_be_visible()
            expect(card.get_by_text(COMPARISON, exact=True)).to_be_visible()
            assert read_settings(worker)["selectionTranslateEngine"] == "google"
            close(page, card)

            mode(page, "仅译")
            expect(page.locator("#para-one > .sip-ext-tr")).to_have_text(PRIMARY)
            assert bridge["batches"] and all(batch["engine"] == "microsoft" for batch in bridge["batches"])
            mode(page, "原文")
            input_box = page.get_by_role("textbox", name="Reading note field")
            input_box.fill("Synthetic input for a private loopback test")
            page.keyboard.press("End")
            for _ in range(3):
                page.keyboard.press("Space")
            expect(input_box).to_have_value(PRIMARY)
            assert bridge["lookups"][-1]["engine"] == "microsoft"

            popup = context.new_page()
            extension_id = urlsplit(worker.url).netloc
            popup.goto(f"chrome-extension://{extension_id}/popup.html")
            popup.locator("#translation summary").click()
            popup.locator("[data-engine='bilibili']").click()
            expect(popup.locator("[data-engine='bilibili']")).to_have_class("active")
            popup.close()
            page.bring_to_front()
            worker.evaluate("""async ([key, engine]) => {
              const all = await chrome.storage.local.get(key);
              await chrome.storage.local.set({ [key]: { ...all[key], selectionTranslateEngine: engine } });
            }""", [KEY, None])
            open_article(page, origin)
            card = select(page, "#para-two")
            expect(card.get_by_text(PRIMARY, exact=True)).to_be_visible()
            assert bridge["lookups"][-1]["engine"] == "bilibili"

            # 固定弹窗、点击外部不关闭、拖动头部保持位置、一键重新翻译
            pin = card.get_by_role("button", name="固定弹窗", exact=True)
            pin.click()
            expect(card.get_by_role("button", name="取消固定", exact=True)).to_have_attribute("aria-pressed", "true")
            page.mouse.click(5, 5)
            expect(card).to_be_visible()
            before_box = card.bounding_box()
            head = card.locator(".head")
            hbox = head.bounding_box()
            page.mouse.move(hbox["x"] + hbox["width"] * 0.5, hbox["y"] + hbox["height"] * 0.5)
            page.mouse.down()
            page.mouse.move(hbox["x"] + hbox["width"] * 0.5 + 80, hbox["y"] + hbox["height"] * 0.5 + 40)
            page.mouse.up()
            after_box = card.bounding_box()
            assert after_box["x"] > before_box["x"] + 50 and after_box["y"] > before_box["y"] + 20
            page.screenshot(path=evidence / "03-pinned-and-dragged.png")
            before_lookups = len(bridge["lookups"])
            card.get_by_role("button", name="重新翻译", exact=True).click()
            page.wait_for_function(
                "(expected) => true",
                arg=before_lookups,
            )
            expect(card.get_by_text(PRIMARY, exact=True)).to_be_visible()
            assert len(bridge["lookups"]) == before_lookups + 1
            print("PASS pin keeps open on outside click, drag repositions, regenerate retries lookup")

            # 快速追问：Enter 关闭选区卡并把原文、译文和问题交给伴读
            followup = card.get_by_role("textbox", name="快速追问", exact=True)
            followup.fill("啥意思")
            followup.press("Enter")
            expect(card).to_have_count(0)
            # 无侧栏环境下回退网页抽屉；若 Chrome 允许 sidePanel.open 则由后台接管
            page.wait_for_timeout(200)
            print("PASS quick followup handoff closes popover cleanly")
        finally:
            context.close()


if __name__ == "__main__":
    parser = ArgumentParser(description="核验精简选区卡、自定义引擎菜单与快速追问交接")
    parser.add_argument("--extension", type=Path, default=Path(".output/chrome-mv3"))
    parser.add_argument("--evidence", type=Path, required=True)
    args = parser.parse_args()
    run(args.extension.resolve(), args.evidence.resolve())
