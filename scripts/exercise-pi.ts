
// [INPUT]: 短期 Sip 服务配置与固定版本的 Cindy Pi HTTP 客户端。
// [OUTPUT]: 只显示每组成功数和异常类型。
// [POS]: 只连接当前机器的临时 Sip 实例。不读取真实助手配置。
// [PROTOCOL]: Update this header on change, then check AGENTS.md
import { readFileSync } from "node:fs";
const info = JSON.parse(readFileSync(process.argv[2], "utf8"));
const endpoint = new URL(info.url);
if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1" || endpoint.pathname !== "/mcp" || !endpoint.port) throw Error("unexpected test endpoint");
let bad=0;
for (const scope of ["anonymous", "readOnlyAuthorization", "authorization"]) {
    const headerEnvVars = {};
    if (scope !== "anonymous") {
        if (!info[scope]?.startsWith("Bearer ")) throw Error("no credential in test profile");
        process.env.CINDY_SIP_TEST_ONLY = info[scope];
        headerEnvVars.authorization = "CINDY_SIP_TEST_ONLY";
    }
    const results={};
    const record=k=>{results[k]=(results[k]||0)+1};
    async function run() {
        const api = new McpHttpClient({name:"sip", url:info.url, remote:{headerEnvVars,requestTimeoutMs:9000}}, "");
        try {
            await api.initialize();
            if (scope==="anonymous"||api.serverInfoName!=="sip-mcp") throw Error("unexpected identity");
            const list=await api.request("tools/list",{});
            if (!list?.tools?.length) throw Error("unexpected tools");
            api.finishStartup();
            record("ok-"+list.tools.length);
        } catch(e) {
            if(scope==="anonymous"&&e?.message==="HTTP 401"){record("expected-401");}
            else {bad++;record(safeMcpFailure(e));}
        } finally {
            await api.close();
        }
    }
    for(let i=0;i<40;i++) await run();
    for(let i=0;i<10;i++) await Promise.all(Array.from({length:8},run));
    console.log(scope,"120",JSON.stringify(results));
}
console.log("Cindy Pi attempts 360 unexpected",bad);
if(bad)process.exitCode=1;
