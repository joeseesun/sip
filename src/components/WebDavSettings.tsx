/**
 * [INPUT]: SIP_ACCENT、nsh 原语（Clipboard、openUrl）、Input、ArtToggle、SipButton、Icons 与 bookStore 的书籍云同步状态与接口。
 * [OUTPUT]: 已保存位置选择与收发方向。WebDavSettings 查找私人目录，验证进度往返。提供自动同步、分项授权和独立密钥备份。useWebDavSync 按启动与定时事件触发同步。
 * [POS]: 书籍云同步配置卡片与后台调度钩子，支持「云盘文件夹（iCloud / 坚果云本地盘，免密码一键开启）」与「WebDAV（坚果云直达授权页 + 剪贴板填密 / NAS / Alist）」，已配置后默认收起表单。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { cleanup, Clipboard, effect, openUrl, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { t } from "../utils/i18n";
import { sipApi } from "../api/client";
import { notify } from "../store/appStore";
import {
  reloadWebDavStatus,
  syncWebDavNow,
  webDavBrowserOpen,
  webDavModalOpen,
  webDavStatus,
  webDavSyncing,
} from "../store/bookStore";
import type { SyncLocation, AppSyncScopes, BookSyncMode, DetectedCloudFolder, WebDavPresetId } from "../types";
import { SIP_ACCENT } from "../utils/tokens";
import { ArtToggle } from "./ArtControls";
import { Check, Cloud, ExternalLink, FolderOpen, Ico, RefreshCw } from "./Icons";
import { SipButton } from "./SipButton";

const NUTSTORE_DAV_URL = "https://dav.jianguoyun.com/dav/";
const currentCheck = signal<{id:string;time:number}|null>(null);
const NUTSTORE_SAFETY_URL = "https://www.jianguoyun.com/#/safety";

const PRESETS: readonly {
  id: WebDavPresetId;
  label: string;
  url: string;
  placeholder: string;
  userLabel: string;
  userPlaceholder: string;
  passLabel: string;
  passPlaceholder: string;
  hint: string;
}[] = [
  {
    id: "nutstore",
    label: "坚果云",
    url: NUTSTORE_DAV_URL,
    placeholder: NUTSTORE_DAV_URL,
    userLabel: "坚果云邮箱",
    userPlaceholder: "name@example.com",
    passLabel: "应用密码",
    passPlaceholder: "粘贴坚果云生成的应用密码",
    hint: "点上方按钮直达坚果云安全页，在「第三方应用管理」新建名为 Sip 的应用密码，复制回来粘贴即可。",
  },
  {
    id: "nextcloud",
    label: "Nextcloud",
    url: "",
    placeholder: "https://你的域名/remote.php/dav/files/用户名/",
    userLabel: "用户名",
    userPlaceholder: "Nextcloud 登录用户名",
    passLabel: "应用密码",
    passPlaceholder: "建议在安全设置中生成应用密码",
    hint: "支持 Nextcloud 与 ownCloud，填写 WebDAV 地址与账号即可。",
  },
  {
    id: "synology",
    label: "群晖 NAS",
    url: "",
    placeholder: "https://nas.example.com:5006",
    userLabel: "NAS 账号",
    userPlaceholder: "群晖用户名",
    passLabel: "密码",
    passPlaceholder: "群晖登录密码",
    hint: "需在群晖套件中心开启 WebDAV Server（默认 HTTPS 端口 5006）。",
  },
  {
    id: "alist",
    label: "Alist / OpenList",
    url: "",
    placeholder: "https://你的域名/dav",
    userLabel: "账号",
    userPlaceholder: "Alist 用户名",
    passLabel: "密码",
    passPlaceholder: "Alist 密码",
    hint: "可直接指向网盘里已有的电子书文件夹，Sip 会自动识别并按需下载阅读。",
  },
  {
    id: "custom",
    label: "其他",
    url: "",
    placeholder: "https://example.com/dav/",
    userLabel: "账号",
    userPlaceholder: "WebDAV 用户名",
    passLabel: "密码",
    passPlaceholder: "WebDAV 密码",
    hint: "支持任意标准 WebDAV 网盘或自建服务。",
  },
];

const fieldCls =
  "h-9 rounded-lg border border-border bg-sidebar px-3 text-[12.5px] text-foreground";

function presetLabel(id: string): string {
  return PRESETS.find((p) => p.id === id)?.label ?? "WebDAV";
}

function shortenPath(p: string): string {
  return p
    .replace(/^\/Users\/[^/]+\/Library\/Mobile Documents\/com~apple~CloudDocs/, "iCloud 云盘")
    .replace(/^\/Users\/[^/]+/, "~");
}

function formatSyncTime(ts: number): string {
  if (!ts) return "尚未同步";
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(
    d.getMinutes()
  ).padStart(2, "0")}`;
}

export function useWebDavSync() {
  const first = setTimeout(() => {
    void reloadWebDavStatus().then((st) => {
      if (st?.configured && st.config.enabled && st.config.autoSync) {
        void syncWebDavNow(false);
      }
    });
  }, 8000);
  const interval = setInterval(() => {
    const st = webDavStatus();
    if (st?.configured && st.config.enabled && st.config.autoSync) {
      void syncWebDavNow(false);
    }
  }, 180_000);
  cleanup(() => {
    clearTimeout(first);
    clearInterval(interval);
  });
}

export function WebDavSettings(props: { inDialog?: boolean }) {
  void reloadWebDavStatus(true);

  const mode = signal<BookSyncMode>("folder");
  const localFolder = signal("");
  const localFolderLabel = signal("");
  const preset = signal<string>("nutstore");
  const url = signal(NUTSTORE_DAV_URL);
  const showNutstoreUrl = signal(false);
  const remoteDir = signal("/Sip");
  const rooms = signal<{name:string;marked:boolean}[] | null>(null);
  const selected = signal(false);
  const confirmSync = signal<"auto"|"once"|"full"|"send"|null>(null);
  const firstNut = () => (!configured() || editing()) && mode()==="webdav" && preset()==="nutstore" && !showNutstoreUrl();
  const needRoom = () => firstNut() && !selected();
  function clearRoom() {
    rooms.set(null);
    selected.set(false);
    feedback.set(null);
  }
  const username = signal("");
  const password = signal("");
  const enabled = signal(true);
  const autoSync = signal(true);
  const onDemandDownload = signal(true);
  const scanSubfolders = signal(false);
  const scopes = signal<AppSyncScopes>({
    books: true,
    subscriptions: true,
    mediaShows: true,
    readingState: true,
    pagePoints: false,
    podcastContinuity: false,
    podcastLessons: false,
    highlights: true,
    vocab: true,
    memory: true,
    settings: true,
    quickPrompts: false,
    transcripts: false,
    clips: false,
    aiConfig: false,
  });

  const keysExpanded = signal(false);
  const keyPassphrase = signal("");
  const keyPreviewCount = signal<number | null>(null);
  const keyFiles = signal<{ id: string; time: number; legacy: boolean }[]>([]);
  const keyBusy = signal(false);
  const keyFeedback = signal<{ ok: boolean; text: string } | null>(null);

  const hydrated = signal(false);
  const editing = signal(false);
  const testing = signal(false);
  const saving = signal(false);
  const feedback = signal<{ ok: boolean; text: string } | null>(null);

  function hydrateFromStatus(st = webDavStatus()) {
    if (!st) return;
    keysExpanded.set(false);
    keyPassphrase.set("");
    keyFiles.set([]);
    keyFeedback.set(null);
    const detected = st.detectedFolders ?? [];
    const nextMode: BookSyncMode = st.configured
      ? st.config.mode === "folder"
        ? "folder"
        : "webdav"
      : detected.length > 0
        ? "folder"
        : "webdav";
    mode.set(nextMode);
    if (st.config.localFolder) {
      localFolder.set(st.config.localFolder);
      localFolderLabel.set(st.config.localFolderLabel || "自定义文件夹");
    } else if (detected.length > 0) {
      localFolder.set(detected[0].path);
      localFolderLabel.set(detected[0].label);
    } else {
      localFolder.set("");
      localFolderLabel.set("");
    }
    const nextPreset = st.config.preset || "nutstore";
    preset.set(nextPreset);
    url.set(st.config.url || (nextPreset === "nutstore" ? NUTSTORE_DAV_URL : ""));
    showNutstoreUrl.set(Boolean(st.config.url && st.config.url !== NUTSTORE_DAV_URL));
    clearRoom();
    confirmSync.set(null);
    remoteDir.set(st.configured ? st.config.remoteDir || "/SipBooks" : "/Sip");
    username.set(st.config.username || "");
    password.set("");
    enabled.set(st.configured ? st.config.enabled : true);
    autoSync.set(st.configured && st.config.autoSync !== false);
    onDemandDownload.set(st.config.onDemandDownload !== false);
    scanSubfolders.set(Boolean(st.config.scanSubfolders));
    const sc = st.config.scopes;
    scopes.set({
      books: sc?.books !== false,
      subscriptions: sc?.subscriptions !== false,
      mediaShows: sc?.mediaShows !== false,
      readingState: sc?.readingState !== false,
      pagePoints: sc?.pagePoints === true,
      podcastContinuity: sc?.podcastContinuity === true,
      podcastLessons: sc?.podcastLessons === true,
      highlights: sc?.highlights !== false,
      vocab: sc?.vocab !== false,
      memory: st.configured && sc?.memory !== false,
      settings: st.configured && sc?.settings !== false,
      quickPrompts: sc?.quickPrompts === true,
      transcripts: sc?.transcripts === true,
      clips: sc?.clips === true,
      aiConfig: sc?.aiConfig === true,
    });
  }

  effect(() => {
    const st = webDavStatus();
    if (!st || hydrated()) return;
    hydrated.set(true);
    hydrateFromStatus(st);
  });

  const activePreset = () => PRESETS.find((p) => p.id === preset()) ?? PRESETS[0];
  const configured = () => Boolean(webDavStatus()?.configured);
  const detectedFolders = () => webDavStatus()?.detectedFolders ?? [];
  const locations=()=>webDavStatus()?.locations ?? [];
  const only=()=>Boolean(webDavStatus()?.config.receiveOnly);
  const choosing=signal(false);
  const managing=signal(false);
  const pending=signal<SyncLocation|null>(null);
  const problem=signal("");
  const renew=signal(false);
  const showForm = () => (!configured() && locations().length===0) || editing();
  const showList = () => !editing() && (choosing() || (!configured() && locations().length>0));
  function locationLabel(item:SyncLocation) {
    const provider=item.provider==="dav.jianguoyun.com"?presetLabel("nutstore"):item.provider;
    return [provider,item.account,shortenPath(item.path)].filter(Boolean).join(" · ");
  }
  function closeList() {
    pending.set(null); managing.set(false); choosing.set(false);
    password.set(""); renew.set(false); problem.set(""); confirmSync.set(null);
  }
  function addLocation(){
    closeList(); editing.set(true); customizing.set(false);
    mode.set("webdav"); username.set(""); url.set(NUTSTORE_DAV_URL);
    selectPreset("nutstore"); remoteDir.set("/Sip");
    localFolder.set(""); localFolderLabel.set("");
  }
  async function applyLocation(){
    const item=pending();
    if(!item || busy())return;
    saving.set(true);
    try {
      const st=await sipApi.changeSyncLocation(item.id,managing() && !renew()?"remove":"activate",renew()?password():undefined);
      webDavStatus.set(st); hydrateFromStatus(st);
      customizing.set(false); feedback.set(null); closeList();
    } catch(e) {
      renew.set(renew() || (!item.folder && /401|密码无效|账号或密码不对/.test(String(e))));
      problem.set(/401|密码无效|账号或密码不对/.test(String(e))?t("syncV2.update"):String(e));
    } finally {saving.set(false);password.set("")}
  }
  async function changeMode(receiveOnly:boolean) {
    if(busy() || currentCheck())return;
    saving.set(true); confirmSync.set(null);
    try {
      const st=await sipApi.saveWebDavConfig({receiveOnly,autoSync:receiveOnly && autoSync()});
      webDavStatus.set(st);hydrateFromStatus(st);
    } catch(e){notify(String(e),"error")} finally {saving.set(false)}
  }
  const busy = () => testing() || saving() || webDavSyncing();

  function selectPreset(id: WebDavPresetId) {
    if (busy()) return;
    clearRoom();
    password.set("");
    preset.set(id);
    const p = PRESETS.find((x) => x.id === id);
    if (p && p.url) {
      url.set(p.url);
      showNutstoreUrl.set(false);
    } else if (url() === NUTSTORE_DAV_URL) {
      url.set("");
    }
    feedback.set(null);
  }

  function selectDetectedFolder(f: DetectedCloudFolder) {
    localFolder.set(f.path);
    localFolderLabel.set(f.label);
    feedback.set(null);
  }

  async function pickCustomSyncFolder() {
    try {
      const { path } = await sipApi.pickLocalFolder("选择云盘同步文件夹（如坚果云或 iCloud 目录）");
      if (!path) return;
      localFolder.set(path);
      localFolderLabel.set("自定义文件夹");
      feedback.set(null);
    } catch (e) {
      notify(String(e), "error");
    }
  }

  async function pastePasswordFromClipboard() {
    try {
      const raw = (await Clipboard.readText()).trim().replace(/^["']|["']$/g, "");
      if (!raw) {
        feedback.set({ ok: false, text: "剪贴板为空，请先在坚果云网页复制应用密码" });
        return;
      }
      if (/^https?:\/\//i.test(raw) || raw.includes("\n")) {
        feedback.set({ ok: false, text: "剪贴板里看起来不是应用密码，请确认已复制密码后再试" });
        return;
      }
      clearRoom();
      password.set(raw);
      feedback.set({ ok: true, text: "已填入应用密码" });
    } catch (e) {
      feedback.set({ ok: false, text: `读取剪贴板失败：${String(e)}` });
    }
  }

  async function checkDevices(cancel = false) {
    if (busy()) return;
    testing.set(true);
    const previous = currentCheck();
    try {
      if (!previous) {
        const started = await sipApi.checkWebDav({action:"start"});
        if (!started.id || !started.time) throw new Error();
        currentCheck.set({id:started.id,time:started.time});
        feedback.set({ok:true,text:t("syncV2.wait")});
      } else {
        const res = await sipApi.checkWebDav({...previous,action:cancel?"cancel":"finish"});
        if (!res.pending && (!res.cleaned || (!cancel && res.received !== 75))) throw new Error();
        if (res.cleaned) currentCheck.set(null);
        feedback.set({ok:true,text:res.pending?t("syncV2.wait"):cancel?t("syncV2.cancelled"):t("syncV2.verified")});
      }
    } catch {
      if (cancel && previous && Date.now() - previous.time > 900000) currentCheck.set(null);
      feedback.set({ok:false,text:t("syncV2.checkFailed")});
    } finally { testing.set(false); }
  }

  async function handleTest() {
    if (busy()) return;
    testing.set(true);
    feedback.set(null);
    try {
      if (needRoom()) {
        const draft = {url:url().trim(),username:username().trim(),password:password() || undefined};
        const result = await sipApi.discoverWebDav(draft);
        if (needRoom() && draft.username === username().trim() && draft.password === (password() || undefined)) rooms.set(result.rooms);
        return;
      }
      const res =
        mode() === "folder"
          ? await sipApi.testWebDav({ mode: "folder", localFolder: localFolder().trim() })
          : await sipApi.testWebDav({
              mode: "webdav",
              url: url().trim(),
              remoteDir: remoteDir().trim() || "/SipBooks",
              username: username().trim(),
              password: password() || undefined,
            });
      feedback.set({ ok: true, text: res.message });
    } catch (e) {
      feedback.set({ ok: false, text: `连接失败：${String(e)}` });
    } finally {
      testing.set(false);
    }
  }

  async function handleSave() {
    if (busy()) return;
    saving.set(true);
    feedback.set(null);
    try {
      const payload =
        mode() === "folder"
          ? {
              enabled: true,
              mode: "folder" as const,
              localFolder: localFolder().trim(),
              localFolderLabel: localFolderLabel().trim() || "本地云盘文件夹",
              autoSync: false,
              onDemandDownload: onDemandDownload(),
              scanSubfolders: scanSubfolders(),
              scopes: scopes(),
            }
          : {
              enabled: true,
              mode: "webdav" as const,
              preset: preset(),
              url: url().trim(),
              remoteDir: remoteDir().trim() || "/SipBooks",
              scopes: scopes(),
              username: username().trim(),
              password: password() || undefined,
              autoSync: false,
              onDemandDownload: onDemandDownload(),
              scanSubfolders: scanSubfolders(),
            };
      if (needRoom()) return;
      if (payload.mode === "webdav") {
        await sipApi.testWebDav({...payload, verifyWrite:false});
      }
      if (payload.mode==="webdav" && (payload.username!==username().trim() || payload.url!==url().trim()
          || payload.password!==(password()||undefined) || payload.remoteDir!==(remoteDir().trim()||"/SipBooks"))) {
        throw new Error("连接信息已修改，请重新测试");
      }
      if (payload.mode==="folder") await sipApi.testWebDav(payload);
      if (editing()) payload.scopes={...scopes(),memory:false,settings:false,aiConfig:false,quickPrompts:false,podcastLessons:false,transcripts:false,clips:false,pagePoints:false,podcastContinuity:false};
      const st = await sipApi.saveWebDavConfig(payload);
      webDavStatus.set(st);
      hydrateFromStatus(st);
      editing.set(false);
      feedback.set({ ok: true, text: "✓ 已保存云同步配置" });
      notify("已保存云同步配置");
    } catch (e) {
      feedback.set({ ok: false, text: `保存失败：${String(e)}` });
      notify(`保存失败：${String(e)}`, "error");
    } finally {
      saving.set(false);
    }
  }

  async function handleSync() {
    if (busy()) return;
    feedback.set(null);
    const report = await syncWebDavNow(true);
    if (report) {
      feedback.set({ ok: true, text: `✓ 同步完成：${report.summary}` });
    } else if (webDavStatus()?.config.lastSyncError) {
      const current=locations().find(x=>x.current && !x.folder);
      if(current && /401|账号或密码不对/.test(webDavStatus()!.config.lastSyncError)){
        choosing.set(true);pending.set(current);renew.set(true);
      }
      feedback.set({ ok: false, text: webDavStatus()!.config.lastSyncError });
    }
  }

  async function toggleEnabled(next: boolean) {
    if (busy()) return;
    confirmSync.set(null);
    enabled.set(next);
    if (configured()) {
      try {
        const st = await sipApi.saveWebDavConfig({ enabled: next });
        webDavStatus.set(st);
      } catch (e) {
        enabled.set(!next);
        notify(String(e), "error");
      }
    }
  }

  async function toggleAutoSync(next: boolean) {
    if (busy()) return;
    autoSync.set(next);
    if (configured()) {
      saving.set(true);
      try {
        const st = await sipApi.saveWebDavConfig({ autoSync: next });
        webDavStatus.set(st);
      } catch (e) {
        autoSync.set(!next);
        notify(String(e), "error");
      } finally { saving.set(false); }
    }
  }

  async function toggleOnDemand(next: boolean) {
    onDemandDownload.set(next);
    if (configured()) {
      try {
        const st = await sipApi.saveWebDavConfig({ onDemandDownload: next });
        webDavStatus.set(st);
      } catch (e) {
        notify(String(e), "error");
      }
    }
  }

  async function toggleScanSubfolders(next: boolean) {
    scanSubfolders.set(next);
    if (configured()) {
      try {
        const st = await sipApi.saveWebDavConfig({ scanSubfolders: next });
        webDavStatus.set(st);
      } catch (e) {
        notify(String(e), "error");
      }
    }
  }

  const readingScopes = {
    books: true, subscriptions: true, mediaShows: true, readingState: true,
    highlights: true, vocab: true, pagePoints: true, podcastContinuity: true,
    transcripts: true, clips: true,
  } as const;
  const unified = () => enabled() &&
    (Object.keys(readingScopes) as (keyof typeof readingScopes)[]).every(key => scopes()[key]);
  const customizing = signal(false);
  async function enableReadingSync(full:boolean) {
    if (busy() || !configured() || editing()) return;
    saving.set(true);
    try {
      if (!full && !only() && mode()==="webdav") await sipApi.testWebDav({mode:"webdav",verifyWrite:true});
      const st = await sipApi.saveWebDavConfig({
        enabled: true, autoSync: full ? autoSync() : true, scopes: full ? { ...scopes(), ...readingScopes } : scopes(),
      });
      webDavStatus.set(st);
      hydrateFromStatus(st);
      customizing.set(false);
    } catch (e) {
      notify(String(e), "error");
      return;
    } finally {
      saving.set(false);
    }
    if(!full) await handleSync();
  }

  async function toggleScope(key: keyof AppSyncScopes, next: boolean) {
    if (key === "podcastLessons" && next && !scopes().podcastContinuity) {
      notify(t("podcastRelay.enable"), "error");
      return;
    }
    if (busy()) return;
    const previous = scopes();
    const updated: AppSyncScopes = { ...previous, [key]: next };
    if (key === "podcastContinuity" && !next) updated.podcastLessons = false;
    scopes.set(updated);
    if (configured()) {
      try {
        const st = await sipApi.saveWebDavConfig({ scopes: updated });
        webDavStatus.set(st);
      } catch (e) {
        scopes.set(previous);
        notify(String(e), "error");
      }
    }
  }

  const canSave = () => {
    if (testing() || webDavSyncing()) return false;
    if (mode() === "folder") return Boolean(localFolder().trim());
    return (
      Boolean(url().trim()) &&
      Boolean(username().trim()) &&
      Boolean(password())
    );
  };

  const statusHeadline = () => {
    const st = webDavStatus();
    if (!st) return "";
    const item=locations().find(v=>v.current);
    if(item)return locationLabel(item);
    const synced = `书架记录 ${st.syncedCount} 本${
      st.cloudOnlyCount > 0 ? `（${st.cloudOnlyCount} 本按需下载）` : ""
    }`;
    if (st.config.mode === "folder") {
      const name = st.config.localFolderLabel || "云盘文件夹";
      return `${name} · ${synced}`;
    }
    return `${presetLabel(st.config.preset)} · ${st.config.remoteDir || "/SipBooks"} · ${synced}`;
  };

  const wrapperCls = props.inDialog
    ? "gap-4"
    : "rounded-2xl border border-border bg-card p-5 gap-4";

  return (
    <View testID="webdav-settings" class={wrapperCls}>
      {/* Header */}
      <View class="flex-row items-center justify-between gap-3">
        <View class="flex-1 gap-1">
          <View class="flex-row items-center gap-2">
            <Ico icon={Cloud} size={14} class={SIP_ACCENT.icon} />
            <Text class="text-[14px] font-semibold text-foreground">
              多端云同步
            </Text>
          </View>
          <Text class="text-[12px] leading-[18px] text-[#756F69] dark:text-[#BCB6AC]">
            在电脑、手机和平板上选择同一个私人文件夹。
          </Text>
        </View>
        <If when={configured() && !editing() && !choosing()}>
          <SipButton
            testID="webdav-sync-now"
            label={only()?t("syncV2.receiveNow"):"立即同步"}
            loadingLabel="同步中…"
            safetyTimeoutMs={0}
            icon={RefreshCw}
            size="sm"
            variant="primary"
            loading={webDavSyncing}
            disabled={() => !enabled() || testing() || saving()}
            onPress={() => { if (!only() && !autoSync() && !webDavStatus()?.config.lastSyncAt) confirmSync.set("once"); else void handleSync() }}
          />
        </If>
      </View>

      {/* Compact Status Card when already configured */}
      <If when={configured()}>
        <View class="rounded-xl bg-[#F6F5F1] dark:bg-[#23221E] px-3.5 py-2.5 flex-row items-center justify-between gap-3">
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="line-clamp-1 text-[12.5px] font-medium text-[#26231D] dark:text-[#F3F1EB]">
              {statusHeadline()}
            </Text>
            <If when={!webDavSyncing() && customizing() && Boolean(webDavStatus()?.config.scopes?.podcastContinuity)}>
              <Text class="text-[11.5px] text-muted-foreground">{`${t("podcastRelay.updates")} · ${webDavStatus()?.pendingPodcasts ?? 0}`}</Text>
            </If>
            <Text class="text-[11.5px] text-[#756F69] dark:text-[#A9A39A]">
              {webDavSyncing() ? t("syncV2.running") : enabled() && !webDavStatus()?.config.lastSyncAt ? t("syncV2.ready") : enabled()
                ? `上次完成 ${formatSyncTime(webDavStatus()?.config.lastSyncAt ?? 0)}${
                    customizing() && webDavStatus()?.config.lastSyncSummary
                      ? ` · ${webDavStatus()?.config.lastSyncSummary}`
                      : ""
                  }`
                : "已暂停同步（本机书籍与笔记不受影响）"}
            </Text>
          </View>
          <View class="flex-row items-center gap-2">
            <If when={customizing()}>
            <SipButton
              testID="webdav-browse-btn"
              label="浏览目录"
              size="xs"
              variant="ghost"
              disabled={busy}
              onPress={() => {
                if (props.inDialog) webDavModalOpen.set(false);
                webDavBrowserOpen.set(true);
              }}
            />
            </If>
            <SipButton
              testID="webdav-edit-toggle"
              label={editing() || choosing() ? t("syncV2.close") : t("syncV2.locations")}
              size="xs"
              variant="ghost"
              disabled={() => busy() || !!currentCheck()}
              onPress={() => {
                confirmSync.set(null);
                if(editing()){hydrateFromStatus();editing.set(false);closeList()}
                else if(choosing())closeList();
                else choosing.set(true);
                feedback.set(null);
              }}
            />
          </View>
        </View>
      </If>

      <If when={showList()}>
        <View class="gap-2">
          <If when={!pending()}>
            <Each of={locations()}>
              {(item)=><View class="flex-row items-center gap-2 py-1">
                <Text class="flex-1 text-[12px] text-foreground">{(item().current?"✓  ":"")+locationLabel(item())}</Text>
                <If when={item().current && managing() && !item().folder}>
                  <SipButton size="sm" label={t("syncV2.update")} disabled={busy}
                    onPress={()=>{renew.set(true);pending.set(item())}}/>
                </If>
                <If when={!item().current || managing()}>
                  <SipButton testID={`location-${item().id}`} size="sm" label={managing()?t("syncV2.remove"):t("syncV2.switch")}
                    disabled={busy} onPress={()=>pending.set(item())}/>
                </If>
              </View>}
            </Each>
            <View class="flex-row gap-2">
              <SipButton testID="webdav-add" size="sm" label={t("syncV2.add")} disabled={busy} onPress={addLocation}/>
              <SipButton size="sm" variant="ghost" label={managing()?t("syncV2.close"):t("syncV2.manage")} disabled={busy} onPress={()=>managing.set(!managing())}/>
            </View>
          </If>
          <If when={!!pending()}>
            <Text class="text-[13px] font-medium text-foreground">{pending()?locationLabel(pending()!):""}</Text>
            <Text class="text-[12px] text-muted-foreground">{renew()?t("syncV2.update"):managing()?t("syncV2.removeHint"):t("syncV2.switchHint")}</Text>
            <If when={!!problem()}><Text class="text-[12px] text-foreground">{problem()}</Text></If>
            <If when={renew()}><Input testID="location-password" value={password()} masked class={fieldCls}
              placeholder={t("syncV2.update")} onChange={e=>password.set(e.value)}/></If>
            <View class="flex-row gap-2">
              <SipButton testID="location-confirm" size="sm" variant="primary" loading={saving} disabled={()=>busy() || (renew() && !password())}
                label={renew()?t("syncV2.update"):managing()?t("syncV2.confirmRemove"):problem()?t("syncV2.retry"):t("syncV2.confirmSwitch")} onPress={()=>void applyLocation()}/>
              <SipButton size="sm" variant="ghost" label="取消" disabled={busy} onPress={closeList}/>
            </View>
          </If>
        </View>
      </If>
      {/* Setup / Edit Form */}
      <If when={showForm()}>
        <View class="gap-3.5">
          {/* 2-Way Mode Switcher: Zero-Config Cloud Folder vs WebDAV */}
          <View class="flex-row gap-2">
            {(
              [
                ["folder", "云盘文件夹（免密码）", "一键同步到 iCloud / 坚果云本地盘，不限流"],
                ["webdav", "WebDAV 网盘", "连接坚果云、群晖 NAS 或 Alist"],
              ] as const
            ).map(([m, title, desc]) => (
              <View
                testID={`webdav-mode-${m}`}
                role="button"
                style={{ cursor: "pointer" }}
                onPress={() => {
                  if (busy()) return;
                  clearRoom();
                  mode.set(m);
                  feedback.set(null);
                }}
                class={
                  mode() === m
                    ? "flex-1 rounded-xl border border-sip-dot/30 bg-sip-dot/[0.06] px-3.5 py-2.5 gap-0.5 active:opacity-80"
                    : "flex-1 rounded-xl border-2 border-border bg-[#FAF9F7]/60 dark:bg-[#141311] px-3.5 py-2.5 gap-0.5 hover:bg-accent active:opacity-80"
                }
              >
                <Text class="text-[12.5px] font-semibold text-foreground">
                  {title}
                </Text>
                <Text class="text-[11px] leading-[16px] text-muted-foreground">
                  {desc}
                </Text>
              </View>
            ))}
          </View>

          {/* Mode 1: Zero-Config Cloud Folder */}
          <If when={mode() === "folder"}>
            <View class="gap-2.5">
              <If when={detectedFolders().length > 0}>
                <View class="gap-1.5">
                  <Text class="text-[11.5px] font-medium text-muted-foreground">
                    已检测到本机云盘（点选即用）
                  </Text>
                  <View class="flex-row flex-wrap gap-2">
                    <Each of={detectedFolders()}>
                      {(f) => {
                        const selected = () => localFolder() === f().path;
                        return (
                          <View
                            testID={`webdav-detected-${f().id}`}
                            role="button"
                            style={{ cursor: "pointer" }}
                            onPress={() => selectDetectedFolder(f())}
                            class={
                              selected()
                                ? "flex-row items-center gap-1.5 rounded-lg border border-[#E96F1A]/60 bg-[#E96F1A]/10 px-3 py-1.5 active:opacity-80"
                                : "flex-row items-center gap-1.5 rounded-lg border border-border bg-sidebar px-3 py-1.5 hover:bg-accent active:opacity-80"
                            }
                          >
                            <If when={selected()}>
                              <Ico icon={Check} size={12} class={SIP_ACCENT.icon} />
                            </If>
                            <Text
                              class={
                                selected()
                                  ? `text-[12px] font-medium ${SIP_ACCENT.text}`
                                  : "text-[12px] text-[#35322D] dark:text-[#E5E2DC]"
                              }
                            >
                              {f().label}
                            </Text>
                            <If when={f().bookCount > 0}>
                              <Text class="text-[11px] text-muted-foreground">· {f().bookCount} 本</Text>
                            </If>
                          </View>
                        );
                      }}
                    </Each>
                  </View>
                </View>
              </If>

              <View class="flex-row items-center gap-2">
                <View class="flex-1 rounded-lg border border-border bg-sidebar px-3 h-9 justify-center">
                  <Text class="line-clamp-1 text-[12px] text-[#49453F] dark:text-[#D5D1CA]">
                    {localFolder() ? shortenPath(localFolder()) : "请选择一个云盘同步文件夹"}
                  </Text>
                </View>
                <SipButton
                  testID="webdav-pick-folder"
                  label="选择其他文件夹…"
                  icon={FolderOpen}
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onPress={() => void pickCustomSyncFolder()}
                />
              </View>
              <Text class="text-[11px] leading-[16px] text-muted-foreground">
                与 WebDAV 共用同一套目录格式：A 电脑用坚果云本地盘、B 电脑用 WebDAV 连同一文件夹可无缝互通。
              </Text>
            </View>
          </If>

          {/* Mode 2: WebDAV */}
          <If when={mode() === "webdav"}>
            <View class="gap-3">
              {/* Provider Presets */}
              <View class="gap-1.5">
                <View class="flex-row flex-wrap items-center gap-1.5">
                  {PRESETS.map((p) => (
                    <View
                      testID={`webdav-preset-${p.id}`}
                      role="button"
                      style={{ cursor: "pointer" }}
                      onPress={() => selectPreset(p.id)}
                      class={
                        preset() === p.id
                          ? "rounded-lg bg-[#E96F1A]/10 border border-sip-dot/25 px-2.5 py-1 active:opacity-80"
                          : "rounded-lg border border-border bg-sidebar px-2.5 py-1 hover:bg-accent active:opacity-80"
                      }
                    >
                      <Text
                        class={
                          preset() === p.id
                            ? `text-[11.5px] font-medium ${SIP_ACCENT.text}`
                            : "text-[11.5px] text-muted-foreground"
                        }
                      >
                        {p.label}
                      </Text>
                    </View>
                  ))}
                </View>

                {/* Nutstore 1-Click Direct Jump + Clipboard Assist */}
                <If when={preset() === "nutstore"}>
                  <View class="flex-row flex-wrap items-center gap-2 pt-0.5">
                    <SipButton
                      testID="webdav-nutstore-open"
                      label="打开坚果云生成应用密码"
                      icon={ExternalLink}
                      size="xs"
                      variant="secondary"
                      onPress={() => void openUrl(NUTSTORE_SAFETY_URL)}
                    />
                    <SipButton
                      testID="webdav-paste-pass"
                      label="粘贴剪贴板密码"
                      size="xs"
                      variant="ghost"
                      onPress={() => void pastePasswordFromClipboard()}
                    />
                    <View class="flex-1" />
                    <SipButton
                      label={showNutstoreUrl() ? "隐藏地址" : "查看地址"}
                      size="xs"
                      variant="ghost"
                      onPress={() => { if (!busy()) { clearRoom(); showNutstoreUrl.update((v) => !v) } }}
                    />
                  </View>
                </If>

                <Text class="text-[11.5px] leading-[17px] text-[#807970] dark:text-[#9E988F]">
                  {activePreset().hint}
                </Text>
              </View>

              {/* Fields (Nutstore hides fixed URL by default so user only fills email + password) */}
              <View class="gap-2.5">
                <If when={preset() !== "nutstore" || showNutstoreUrl()}>
                  <View class="flex-row gap-2">
                    <View class="flex-[2] gap-1">
                      <Text class="text-[11.5px] font-medium text-muted-foreground">
                        网盘地址
                      </Text>
                      <Input
                        testID="webdav-url-input"
                        value={url()}
                        onChange={(e) => { clearRoom(); password.set(""); url.set(e.value) }}
                        placeholder={activePreset().placeholder}
                        class={fieldCls}
                      />
                    </View>
                    <View class="flex-1 gap-1">
                      <Text class="text-[11.5px] font-medium text-muted-foreground">
                        同步文件夹
                      </Text>
                      <Input
                        testID="webdav-dir-input"
                        value={remoteDir()}
                        onChange={(e) => remoteDir.set(e.value)}
                        placeholder="/SipBooks"
                        class={fieldCls}
                      />
                    </View>
                  </View>
                </If>

                <View class="flex-row gap-2">
                  <View class="flex-1 gap-1">
                    <Text class="text-[11.5px] font-medium text-muted-foreground">
                      {activePreset().userLabel}
                    </Text>
                    <Input
                      testID="webdav-user-input"
                      value={username()}
                      onChange={(e) => { clearRoom(); password.set(""); username.set(e.value) }}
                      placeholder={activePreset().userPlaceholder}
                      class={fieldCls}
                    />
                  </View>
                  <View class="flex-1 gap-1">
                    <Text class="text-[11.5px] font-medium text-muted-foreground">
                      {activePreset().passLabel}
                    </Text>
                    <Input
                      testID="webdav-pass-input"
                      value={password()}
                      masked
                      onChange={(e) => { clearRoom(); password.set(e.value) }}
                      placeholder={activePreset().passPlaceholder}
                      class={fieldCls}
                    />
                  </View>
                  <If when={preset() === "nutstore" && !showNutstoreUrl() && !firstNut()}>
                    <View style={{ width: 132 }} class="gap-1">
                      <Text class="text-[11.5px] font-medium text-muted-foreground">
                        同步文件夹
                      </Text>
                      <Input
                        testID="webdav-dir-input"
                        value={remoteDir()}
                        onChange={(e) => remoteDir.set(e.value)}
                        placeholder="/SipBooks"
                        class={fieldCls}
                      />
                    </View>
                  </If>
                </View>

                <If when={firstNut() && rooms() !== null}>
                  <View class="gap-1.5">
                    <Text class="text-[12px] text-muted-foreground">{t("syncV2.choose")}</Text>
                    <Each of={rooms() ?? []}>
                      {(room) => <SipButton size="sm" testID={`webdav-room-${room().name}`}
                        label={`/${room().name}${room().marked ? " · " + t("syncV2.found") : ""}`}
                        disabled={busy} onPress={() => { remoteDir.set("/"+room().name); selected.set(true); }} />}
                    </Each>
                    <If when={rooms()?.length === 0}>
                      <SipButton size="sm" label={t("syncV2.create")} disabled={busy}
                        onPress={() => { remoteDir.set("/Sip"); selected.set(true); }} />
                    </If>
                    <If when={selected()}><Text class="text-[12px] text-foreground">{t("syncV2.target")+" "+remoteDir()}</Text></If>
                  </View>
                </If>
              </View>
            </View>
          </If>

          {/* Form Action Row */}
          <View class="flex-row items-center justify-between gap-2 pt-0.5">
            <View class="flex-row items-center gap-2">
              <If when={mode() === "webdav"}>
                <SipButton
                  testID="webdav-test-btn"
                  label={needRoom() ? t("syncV2.discover") : "测试连接"}
                  safetyTimeoutMs={0}
                  loadingLabel="连接中…"
                  size="sm"
                  variant={needRoom()?"primary":"secondary"}
                  loading={testing}
                  disabled={() => saving() || webDavSyncing() || !canSave()}
                  onPress={() => void handleTest()}
                />
              </If>
              <If when={!needRoom()}>
              <SipButton
                testID="webdav-save-btn"
                safetyTimeoutMs={0}
                label={t("syncV2.connect")}
                loadingLabel="保存中…"
                size="sm"
                variant="primary"
                loading={saving}
                disabled={() => !canSave()}
                onPress={() => void handleSave()}
              />
              </If>
            </View>

            <If when={editing()}><SipButton size="sm" label="取消" disabled={busy} onPress={()=>{editing.set(false);hydrateFromStatus();closeList()}}/></If>
          </View>

          {/* Proximity Inline Feedback Right Next to Action Buttons */}
          <If when={Boolean(feedback()) || Boolean(webDavStatus()?.config.lastSyncError)}>
            <Text
              testID="webdav-feedback"
              class={
                feedback()?.ok
                  ? "text-[12px] text-sip-dot"
                  : "text-[12px] text-[#C44234] dark:text-[#F08074]"
              }
            >
              {feedback()?.text || `上次同步失败：${webDavStatus()?.config.lastSyncError}`}
            </Text>
          </If>
        </View>
      </If>

      {/* Proximity Inline Feedback When Configured Card Is Shown */}
      <If when={!webDavSyncing() && !showForm() && (Boolean(feedback()) || Boolean(webDavStatus()?.config.lastSyncError))}>
        <Text
          testID="webdav-feedback"
          class={
            feedback()?.ok
              ? "text-[12px] text-sip-dot"
              : "text-[12px] text-[#C44234] dark:text-[#F08074]"
          }
        >
          {feedback()?.text || `上次同步失败：${webDavStatus()?.config.lastSyncError}`}
        </Text>
      </If>

      <If when={configured() && !editing() && !choosing()}>
        <View class="gap-2 border-t border-border pt-2">
          <View class="flex-row items-center gap-2">
            <Text class="flex-1 text-[12px] text-foreground">{t("syncV2.direction")}</Text>
            <SipButton testID="webdav-both" size="sm" label={t("syncV2.both")} variant={only()?"ghost":"primary"}
              disabled={()=>busy() || !!currentCheck()} onPress={()=>{if(only())confirmSync.set("send")}} />
            <SipButton testID="webdav-receive" size="sm" label={t("syncV2.receive")} variant={only()?"primary":"ghost"}
              disabled={()=>busy() || !!currentCheck()} onPress={()=>{if(!only())void changeMode(true)}} />
          </View>
          <View class="flex-row items-center justify-between gap-2">
            <If when={enabled()}>
              <ArtToggle id="webdav-auto-sync" label="自动同步" value={() => autoSync()}
                change={(v) => { if (v) confirmSync.set("auto"); else void toggleAutoSync(false) }} />
            </If>
            <If when={!enabled()}>
              <SipButton label={t("syncV2.resume")} size="sm" disabled={busy} onPress={() => void toggleEnabled(true)} />
            </If>
            <If when={unified()}>
              <Text testID="webdav-unified-on" class="text-[12px] text-muted-foreground">{t("syncV2.allOn")}</Text>
            </If>
            <SipButton testID="webdav-customize" label={customizing() ? t("syncV2.close") : t("syncV2.customize")}
              size="sm" onPress={() => customizing.set(!customizing())} />
          </View>
          <If when={!!confirmSync()}>
            <Text class="text-[12px] leading-[18px] text-muted-foreground">{confirmSync()==="send"?t("syncV2.allowHint"):confirmSync()==="once"?t("syncV2.onceHint"):confirmSync()==="full"?t("syncV2.allHint"):only()?t("syncV2.receiveHint"):t("syncV2.autoHint")}</Text>
            <View class="flex-row gap-2">
              <SipButton testID="webdav-approve" label={confirmSync()==="send"?t("syncV2.allowSend"):confirmSync()==="once"?"立即同步":confirmSync()==="full"?t("syncV2.fullScope"):t("syncV2.enableAll")} size="sm"
                variant="primary" disabled={busy} onPress={() => {
                  const request=confirmSync(); confirmSync.set(null);
                  if(request==="send")void changeMode(false);
                  else if(request==="once")void handleSync();
                  else if(request)void enableReadingSync(request==="full");
                }} />
              <SipButton label="取消" variant="ghost" size="sm" onPress={() => confirmSync.set(null)} />
            </View>
          </If>
          <If when={customizing()}>
            <View class="flex-row flex-wrap items-center gap-2">
            <ArtToggle
              id="webdav-enabled"
              label="允许此设备同步"
              value={() => enabled()}
              change={(v) => void toggleEnabled(v)}
            />
              <If when={!unified()}>
                <SipButton testID="webdav-unified" label={t("syncV2.fullScope")} size="sm"
                  disabled={busy} onPress={() => confirmSync.set("full")} />
              </If>
              <If when={mode()==="webdav" && !only()}>
                <SipButton testID="webdav-check" label={currentCheck()?t("syncV2.result"):t("syncV2.verify")}
                  size="sm" disabled={busy} onPress={() => void checkDevices()} />
                <If when={!!currentCheck()}>
                  <SipButton label={t("syncV2.abort")} size="sm" disabled={busy} onPress={() => void checkDevices(true)} />
                </If>
              </If>
            </View>
          </If>
        </View>
      </If>
      <If when={configured() && !editing() && !choosing() && customizing()}>
      {/* Sync Scopes Selection */}
      <View class="gap-2 pt-1 border-t border-border">
        <View class="flex-row items-center justify-between">
          <Text class="text-[12px] font-medium text-foreground">同步内容</Text>
          <Text class="text-[11px] text-muted-foreground">
            {t("readerV2.privacy")} {t("podcastRelay.policy")}
          </Text>
        </View>
        <View class="flex-row flex-wrap gap-1.5">
          {(
            [
              ["books", "电子书与进度"],
              ["subscriptions", "订阅源与分组"],
              ["mediaShows", "播客与视频节目"],
              ["transcripts", t("syncV2.transcripts")],
              ["clips", t("syncV2.clips")],
              ["readingState", "已读与收藏"],
              ["pagePoints", t("readerV2.pages")],
              ["podcastContinuity", t("podcastRelay.title")],
              ["podcastLessons", t("podcastRelay.lesson")],
              ["highlights", "跨模态金句"],
              ["vocab", "生词本与熟词"],
              ["memory", "AI 阅读记忆"],
              ["settings", "阅读与界面设置"],
              ["quickPrompts", t("promptSync.label")],
              ["aiConfig", t("syncV2.ai")],
            ] as const
          ).map(([key, label]) => {
            const active = () => Boolean(scopes()[key]);
            return (
              <SipButton
                testID={`webdav-scope-${key}`}
                label={label}
                icon={active() ? Check : undefined}
                size="xs"
                variant={active() ? "accent" : "secondary"}
                onPress={() => void toggleScope(key, !active())}
              />
            );
          })}
        </View>
      </View>

      {/* 密钥迁移只使用已保存的目标。 */}
      <If when={configured() && !editing() && !choosing() && customizing() && !only()}>
        <View class="gap-2 pt-1 border-t border-border">
          <View class="flex-row items-center justify-between">
            <View class="gap-0.5">
              <Text class="text-[12px] font-medium text-foreground">{t("syncV2.keys")}</Text>
              <Text class="text-[11px] text-muted-foreground">
                {t("syncV2.hint")}
              </Text>
            </View>
            <SipButton
              testID="webdav-keys-toggle"
              label={keysExpanded() ? t("syncV2.close") : t("syncV2.manage")}
              size="xs"
              variant="ghost"
              onPress={() => {
                const next = !keysExpanded();
                keysExpanded.set(next);
                keyPassphrase.set("");
                keyFiles.set([]);
                if (next) {
                  keyFeedback.set(null);
                  void sipApi
                    .previewWebDavKeys()
                    .then((r) => keyPreviewCount.set(r.count))
                    .catch(() => {});
                  void sipApi
                    .listWebDavKeys()
                    .then((r) => keyFiles.set(r.files))
                    .catch(() => {});
                }
              }}
            />
          </View>
          <If when={keysExpanded()}>
            <View class="rounded-xl bg-[#F6F5F1] dark:bg-[#23221E] p-3 gap-2.5">
              <View class="flex-row items-center gap-2">
                <Input
                  testID="webdav-keys-passphrase"
                  masked
                  value={keyPassphrase()}
                  onChange={(e) => keyPassphrase.set(e.value)}
                  placeholder={t("syncV2.pass")}
                  class={`${fieldCls} flex-1`}
                />
                <SipButton
                  testID="webdav-keys-save"
                  label={
                    keyPreviewCount() != null
                      ? t("syncV2.uploadCount", {count:keyPreviewCount() ?? 0})
                      : t("syncV2.upload")
                  }
                  loadingLabel={t("syncV2.sending")}
                  size="sm"
                  variant="primary"
                  loading={keyBusy}
                  disabled={() => keyBusy() || keyPassphrase().trim().length < 12}
                  onPress={async () => {
                    keyBusy.set(true);
                    keyFeedback.set(null);
                    try {
                      const res = await sipApi.saveWebDavKeys(keyPassphrase());
                      keyFeedback.set({
                        ok: true,
                        text: t("syncV2.uploaded", {count:res.count}),
                      });
                      const listed = await sipApi.listWebDavKeys();
                      keyFiles.set(listed.files);
                    } catch (e) {
                      keyFeedback.set({ ok: false, text: String(e) });
                    } finally {
                      keyPassphrase.set(""); keyBusy.set(false);
                    }
                  }}
                />
              </View>
              <If when={keyFiles().length > 0}>
                <View class="gap-1.5">
                  <Each of={keyFiles()}>
                    {(item) => (
                      <View class="flex-row items-center justify-between gap-2 rounded-lg bg-card px-2.5 py-1.5">
                        <Text class="text-[11.5px] text-foreground">
                          {formatSyncTime(item().time)}
                          {item().legacy ? " · " + t("syncV2.mobile") : " · " + t("syncV2.shared")}
                        </Text>
                        <SipButton
                          label={t("syncV2.restore")}
                          loadingLabel={t("syncV2.restoring")}
                          size="xs"
                          variant="secondary"
                          disabled={() => keyBusy() || keyPassphrase().trim().length < 12}
                          onPress={async () => {
                            keyBusy.set(true);
                            keyFeedback.set(null);
                            try {
                              const res = await sipApi.restoreWebDavKeys(
                                item().id,
                                keyPassphrase(),
                                item().legacy
                              );
                              keyFeedback.set({
                                ok: true,
                                text: t("syncV2.restored", {added:res.added, skipped:res.skipped}),
                              });
                            } catch (e) {
                              keyFeedback.set({ ok: false, text: String(e) });
                            } finally {
                              keyPassphrase.set(""); keyBusy.set(false);
                            }
                          }}
                        />
                      </View>
                    )}
                  </Each>
                </View>
              </If>
              <If when={Boolean(keyFeedback())}>
                <Text
                  testID="webdav-keys-feedback"
                  class={
                    keyFeedback()?.ok
                      ? "text-[11.5px] text-sip-dot"
                      : "text-[11.5px] text-[#C44234] dark:text-[#F08074]"
                  }
                >
                  {keyFeedback()?.text}
                </Text>
              </If>
            </View>
          </If>
        </View>
      </If>

      </If>
      <If when={configured() && !editing() && !choosing() && customizing()}>
      <View class="gap-2 pt-1 border-t border-border">
        <View class="gap-0.5">
          <ArtToggle
            id="webdav-on-demand"
            label="按需下载（省空间）"
            value={() => onDemandDownload()}
            change={(v) => void toggleOnDemand(v)}
          />
          <Text class="text-[11px] text-muted-foreground">
            云端新书先只显示封面和进度，点开阅读时再下载原件。
          </Text>
        </View>
        <View class="gap-0.5">
          <ArtToggle
            id="webdav-scan-subfolders"
            label="自动扫描子文件夹"
            value={() => scanSubfolders()}
            change={(v) => void toggleScanSubfolders(v)}
          />
          <Text class="text-[11px] text-muted-foreground">
            同步时递归发现子文件夹里的书；如果网盘藏书很多，建议关闭并改用「浏览目录」按需挑书。
          </Text>
        </View>
      </View>
      </If>
    </View>
  );
}
