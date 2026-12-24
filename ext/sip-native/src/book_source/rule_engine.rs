/**
 * [INPUT]: depends on dom_query, serde_json, regex, js_sandbox, net::resolve_url
 * [OUTPUT]: exports EvalPayload, EvalContext, eval_rule_list, eval_rule_string, eval_rule_html, apply_replace_regex
 * [POS]: Multi-stage Legado 3.0 Rule Pipeline supporting Default/CSS/XPath(HTML5ever)/JSONPath/Regex/&&/||/%%/{{}}/@js:
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use crate::book_source::js_sandbox::{self, JsExecEnv};
use crate::book_source::net::resolve_url;
use dom_query::{Document, NodeId};
use regex::Regex;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;

#[derive(Clone)]
pub enum EvalPayload {
    Html { doc: Arc<Document>, nodes: Vec<NodeId> },
    Json(Value),
    Text(String),
    List(Vec<EvalPayload>),
}

impl EvalPayload {
    pub fn from_source(raw: &str) -> Self {
        let t = raw.trim();
        if t.starts_with('{') || t.starts_with('[') {
            if let Ok(v) = serde_json::from_str::<Value>(t) {
                return EvalPayload::Json(v);
            }
        }
        let doc = Arc::new(Document::from(raw));
        let roots: Vec<NodeId> = doc.select("html").nodes().iter().map(|n| n.id).collect();
        let nodes = if roots.is_empty() {
            doc.select("body").nodes().iter().map(|n| n.id).collect()
        } else {
            roots
        };
        EvalPayload::Html { doc, nodes }
    }

    pub fn into_text(&self, is_url: bool, base_url: &str) -> String {
        let raw = match self {
            EvalPayload::Text(s) => s.clone(),
            EvalPayload::Json(v) => json_val_to_string(v),
            EvalPayload::Html { doc, nodes } => nodes
                .iter()
                .map(|id| doc.tree.get(id).map(|_| dom_query::NodeRef::new(*id, &doc.tree).text().to_string()).unwrap_or_default())
                .filter(|s| !s.trim().is_empty())
                .collect::<Vec<_>>()
                .join("\n"),
            EvalPayload::List(items) => items
                .iter()
                .map(|it| it.into_text(is_url, base_url))
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("\n"),
        };
        if is_url {
            resolve_url(base_url, raw.trim())
        } else {
            raw
        }
    }

    pub fn into_html(&self) -> String {
        match self {
            EvalPayload::Text(s) => s.clone(),
            EvalPayload::Json(v) => json_val_to_string(v),
            EvalPayload::Html { doc, nodes } => nodes
                .iter()
                .map(|id| dom_query::NodeRef::new(*id, &doc.tree).inner_html().to_string())
                .collect::<Vec<_>>()
                .join("\n"),
            EvalPayload::List(items) => items
                .iter()
                .map(|it| it.into_html())
                .collect::<Vec<_>>()
                .join("\n"),
        }
    }

    pub fn into_items(self) -> Vec<EvalPayload> {
        match self {
            EvalPayload::List(v) => v,
            EvalPayload::Html { doc, nodes } => nodes
                .into_iter()
                .map(|id| EvalPayload::Html {
                    doc: Arc::clone(&doc),
                    nodes: vec![id],
                })
                .collect(),
            EvalPayload::Json(Value::Array(arr)) => {
                arr.into_iter().map(EvalPayload::Json).collect()
            }
            other => vec![other],
        }
    }

    pub fn is_empty(&self) -> bool {
        match self {
            EvalPayload::Text(s) => s.trim().is_empty(),
            EvalPayload::Html { nodes, .. } => nodes.is_empty(),
            EvalPayload::Json(Value::Null) => true,
            EvalPayload::Json(Value::String(s)) => s.trim().is_empty(),
            EvalPayload::Json(Value::Array(a)) => a.is_empty(),
            EvalPayload::List(l) => l.is_empty(),
            _ => false,
        }
    }
}

fn json_val_to_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

#[derive(Clone, Default)]
pub struct EvalContext {
    pub base_url: String,
    pub key: String,
    pub page: i64,
    pub book_name: String,
    pub book_author: String,
    pub book_url: String,
    pub book_origin: String,
    pub dur_chapter_title: String,
    pub vars: HashMap<String, String>,
}

/// Evaluates a rule and returns a list of payloads (for `bookList`, `chapterList`, etc.).
pub fn eval_rule_list(
    payload: &EvalPayload,
    raw_rule: &str,
    ctx: &mut EvalContext,
    js_env: Option<&JsExecEnv>,
) -> Vec<EvalPayload> {
    let mut rule = raw_rule.trim();
    if rule.is_empty() {
        return Vec::new();
    }
    let reverse = if let Some(rest) = rule.strip_prefix('-') {
        rule = rest.trim();
        true
    } else if let Some(rest) = rule.strip_prefix('+') {
        rule = rest.trim();
        false
    } else {
        false
    };
    let mut out = eval_pipeline(payload, rule, ctx, js_env, false, false).into_items();
    if reverse {
        out.reverse();
    }
    out
}

pub fn eval_rule_payload(
    payload: &EvalPayload,
    raw_rule: &str,
    ctx: &mut EvalContext,
    js_env: Option<&JsExecEnv>,
) -> EvalPayload {
    let rule = raw_rule.trim();
    if rule.is_empty() {
        return payload.clone();
    }
    eval_pipeline(payload, rule, ctx, js_env, false, false)
}

pub fn eval_rule_string(
    payload: &EvalPayload,
    raw_rule: &str,
    ctx: &mut EvalContext,
    js_env: Option<&JsExecEnv>,
    is_url: bool,
) -> String {
    let rule = raw_rule.trim();
    if rule.is_empty() {
        return String::new();
    }
    eval_pipeline(payload, rule, ctx, js_env, false, is_url).into_text(is_url, &ctx.base_url)
}

pub fn eval_rule_html(
    payload: &EvalPayload,
    raw_rule: &str,
    ctx: &mut EvalContext,
    js_env: Option<&JsExecEnv>,
) -> String {
    let rule = raw_rule.trim();
    if rule.is_empty() {
        return String::new();
    }
    let res = eval_pipeline(payload, rule, ctx, js_env, true, false);
    res.into_html()
}

/// Splits rule into ordered `Selector` and `Js` stages (`<js>...</js>` and `@js:...`).
enum Stage {
    Selector(String),
    Js(String),
}

fn split_stages(raw: &str) -> Vec<Stage> {
    let mut stages = Vec::new();
    let mut rest = raw;
    loop {
        if rest.is_empty() {
            break;
        }
        let xml_pos = rest.find("<js>");
        let at_pos = rest.find("@js:");
        let next = match (xml_pos, at_pos) {
            (Some(a), Some(b)) => {
                if a < b { Some((a, true)) } else { Some((b, false)) }
            }
            (Some(a), None) => Some((a, true)),
            (None, Some(b)) => Some((b, false)),
            (None, None) => None,
        };
        match next {
            None => {
                let s = rest.trim();
                if !s.is_empty() {
                    stages.push(Stage::Selector(s.to_string()));
                }
                break;
            }
            Some((pos, true)) => {
                let before = rest[..pos].trim();
                if !before.is_empty() {
                    stages.push(Stage::Selector(before.to_string()));
                }
                let after_open = &rest[pos + 4..];
                if let Some(end_pos) = after_open.find("</js>") {
                    stages.push(Stage::Js(after_open[..end_pos].trim().to_string()));
                    rest = &after_open[end_pos + 5..];
                } else {
                    stages.push(Stage::Js(after_open.trim().to_string()));
                    break;
                }
            }
            Some((pos, false)) => {
                let before = rest[..pos].trim();
                if !before.is_empty() {
                    stages.push(Stage::Selector(before.to_string()));
                }
                let code = rest[pos + 4..].trim();
                if !code.is_empty() {
                    stages.push(Stage::Js(code.to_string()));
                }
                break;
            }
        }
    }
    stages
}

fn eval_pipeline(
    initial: &EvalPayload,
    raw_rule: &str,
    ctx: &mut EvalContext,
    js_env: Option<&JsExecEnv>,
    prefer_html: bool,
    is_url: bool,
) -> EvalPayload {
    let stages = split_stages(raw_rule);
    let mut cur = initial.clone();
    let has_js_after = |idx: usize| stages.iter().skip(idx + 1).any(|s| matches!(s, Stage::Js(_)));

    for (idx, stage) in stages.iter().enumerate() {
        match stage {
            Stage::Selector(expr) => {
                let stage_is_url = is_url && !has_js_after(idx);
                let has_template = expr.contains("{{") && expr.contains("}}");
                if has_template {
                    let (tpl_body, regex_tail) = split_regex_tail(expr.trim());
                    let mut out = interpolate_templates(tpl_body, &cur, ctx, js_env);
                    if let Some(rt) = regex_tail {
                        out = apply_replace_regex(&out, rt);
                    }
                    cur = EvalPayload::Text(out);
                } else {
                    cur = eval_combinator(
                        &cur,
                        expr,
                        ctx,
                        prefer_html || has_js_after(idx),
                        stage_is_url,
                    );
                }
            }
            Stage::Js(code) => {
                if let Some(env) = js_env {
                    let result_str = if prefer_html {
                        cur.into_html()
                    } else {
                        cur.into_text(false, &ctx.base_url)
                    };
                    let src_str = initial.into_html();
                    if let Ok(js_out) = js_sandbox::eval_js(env, code, &result_str, &src_str, ctx) {
                        let t = js_out.trim();
                        if (t.starts_with('{') || t.starts_with('[')) && serde_json::from_str::<Value>(t).is_ok() {
                            cur = EvalPayload::from_source(t);
                        } else {
                            cur = EvalPayload::Text(js_out);
                        }
                    } else {
                        cur = EvalPayload::Text(String::new());
                    }
                }
            }
        }
    }
    cur
}

fn interpolate_templates(
    expr: &str,
    payload: &EvalPayload,
    ctx: &mut EvalContext,
    js_env: Option<&JsExecEnv>,
) -> String {
    if !expr.contains("{{") {
        return expr.to_string();
    }
    let mut out = String::new();
    let mut rest = expr;
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        if let Some(end) = after.find("}}") {
            let inner = after[..end].trim();
            let val = if inner == "key" {
                ctx.key.clone()
            } else if inner == "page" {
                ctx.page.to_string()
            } else if inner == "baseUrl" {
                ctx.base_url.clone()
            } else if inner.starts_with("@@")
                || inner.starts_with("@css:")
                || inner.starts_with("@xpath:")
                || inner.starts_with("//")
                || inner.starts_with("$.")
                || inner.starts_with("@json:")
            {
                let sub = inner.strip_prefix("@@").unwrap_or(inner);
                eval_combinator(payload, sub, ctx, false, false).into_text(false, &ctx.base_url)
            } else if let Some(env) = js_env {
                let src = payload.into_html();
                js_sandbox::eval_js(env, inner, "", &src, ctx).unwrap_or_default()
            } else {
                String::new()
            };
            out.push_str(&val);
            rest = &after[end + 2..];
        } else {
            out.push_str(&rest[start..]);
            rest = "";
        }
    }
    out.push_str(rest);
    out
}

/// Handles `##pattern##replacement` (and trailing `###` first-only flag).
pub fn apply_replace_regex(input: &str, regex_tail: &str) -> String {
    let tail = regex_tail.trim();
    if tail.is_empty() {
        return input.to_string();
    }
    let first_only = tail.ends_with("###");
    let clean = tail.trim_end_matches("###");
    let mut parts = clean.split("##");
    let pat = parts.next().unwrap_or("");
    let rep = parts.next().unwrap_or("");
    if pat.is_empty() {
        return input.to_string();
    }
    let Ok(re) = Regex::new(pat) else {
        return input.to_string();
    };
    if first_only {
        re.replace(input, rep).to_string()
    } else {
        re.replace_all(input, rep).to_string()
    }
}

fn split_regex_tail(expr: &str) -> (&str, Option<&str>) {
    // Avoid splitting inside quotes or `::` URLs
    if let Some(pos) = expr.find("##") {
        (&expr[..pos], Some(&expr[pos + 2..]))
    } else {
        (expr, None)
    }
}

fn eval_combinator(
    payload: &EvalPayload,
    raw: &str,
    ctx: &mut EvalContext,
    prefer_html: bool,
    is_url: bool,
) -> EvalPayload {
    let (expr, regex_tail) = split_regex_tail(raw.trim());

    let mut res = if expr.contains("||") {
        let mut chosen = EvalPayload::Text(String::new());
        for alt in expr.split("||") {
            let a = alt.trim();
            if a.is_empty() {
                continue;
            }
            let r = eval_and_or_single(payload, a, ctx, prefer_html, is_url);
            if !r.is_empty() {
                chosen = r;
                break;
            }
        }
        chosen
    } else {
        eval_and_or_single(payload, expr, ctx, prefer_html, is_url)
    };

    if let Some(rt) = regex_tail {
        let text = if prefer_html {
            res.into_html()
        } else {
            res.into_text(false, &ctx.base_url)
        };
        res = EvalPayload::Text(apply_replace_regex(&text, rt));
    }
    res
}

fn eval_and_or_single(
    payload: &EvalPayload,
    expr: &str,
    ctx: &mut EvalContext,
    prefer_html: bool,
    is_url: bool,
) -> EvalPayload {
    if expr.contains("%%") {
        let parts: Vec<Vec<EvalPayload>> = expr
            .split("%%")
            .map(|p| eval_atomic(payload, p.trim(), ctx, prefer_html, is_url).into_items())
            .collect();
        let max_len = parts.iter().map(|v| v.len()).max().unwrap_or(0);
        let mut interleaved = Vec::new();
        for i in 0..max_len {
            for vec in &parts {
                if let Some(it) = vec.get(i) {
                    interleaved.push(it.clone());
                }
            }
        }
        return EvalPayload::List(interleaved);
    }
    if expr.contains("&&") {
        let mut combined = Vec::new();
        for part in expr.split("&&") {
            let p = part.trim();
            if p.is_empty() {
                continue;
            }
            let r = eval_atomic(payload, p, ctx, prefer_html, is_url);
            if !r.is_empty() {
                combined.push(r);
            }
        }
        if combined.len() == 1 {
            return combined.remove(0);
        }
        return EvalPayload::List(combined);
    }
    eval_atomic(payload, expr.trim(), ctx, prefer_html, is_url)
}

fn eval_atomic(
    payload: &EvalPayload,
    rule: &str,
    ctx: &mut EvalContext,
    prefer_html: bool,
    is_url: bool,
) -> EvalPayload {
    if rule.is_empty() {
        return payload.clone();
    }
    // JSONPath explicit or bare field promotion inside JSON payload
    if let Some(jp) = rule.strip_prefix("@json:") {
        return eval_jsonpath(payload, jp.trim());
    }
    if rule.starts_with("$.") || rule.starts_with("$[") {
        return eval_jsonpath(payload, rule);
    }
    if matches!(payload, EvalPayload::Json(_))
        && !rule.starts_with('@')
        && !rule.starts_with("//")
        && !rule.starts_with("./")
        && !rule.starts_with("class.")
        && !rule.starts_with("tag.")
        && !rule.starts_with("id.")
    {
        return eval_jsonpath(payload, &format!("$.{rule}"));
    }

    // XPath explicit or leading `//` / `./`
    if let Some(xp) = rule.strip_prefix("@xpath:").or_else(|| rule.strip_prefix("@XPath:")) {
        return eval_xpath(payload, xp.trim(), is_url, &ctx.base_url);
    }
    if rule.starts_with("//") || rule.starts_with("./") {
        return eval_xpath(payload, rule, is_url, &ctx.base_url);
    }

    // CSS explicit
    if let Some(css) = rule.strip_prefix("@css:") {
        return eval_css_with_attr(payload, css.trim(), prefer_html, is_url, &ctx.base_url);
    }

    // Default Legado Jsoup chain (`class.x.0@tag.a@text`)
    eval_default_chain(payload, rule, prefer_html, is_url, &ctx.base_url)
}

// ── JSONPath Evaluator ──────────────────────────────────────────────────────

fn eval_jsonpath(payload: &EvalPayload, path: &str) -> EvalPayload {
    let owned_json;
    let root = match payload {
        EvalPayload::Json(v) => v,
        EvalPayload::Text(s) => {
            owned_json = serde_json::from_str::<Value>(s).unwrap_or(Value::Null);
            &owned_json
        }
        _ => return EvalPayload::Text(String::new()),
    };
    let clean = path.trim().strip_prefix('$').unwrap_or(path.trim());
    let mut current = vec![root];
    let mut rest = clean;
    while !rest.is_empty() {
        rest = rest.trim_start_matches('.');
        if rest.is_empty() {
            break;
        }
        if rest.starts_with('[') {
            if let Some(end) = rest.find(']') {
                let idx_str = rest[1..end].trim().trim_matches(['\'', '"']);
                let mut next = Vec::new();
                for cur in &current {
                    match cur {
                        Value::Array(arr) => {
                            if idx_str == "*" {
                                for it in arr { next.push(it); }
                            } else if let Ok(i) = idx_str.parse::<isize>() {
                                let pos = if i < 0 { arr.len() as isize + i } else { i };
                                if pos >= 0 && (pos as usize) < arr.len() {
                                    next.push(&arr[pos as usize]);
                                }
                            }
                        }
                        Value::Object(map) => {
                            if let Some(v) = map.get(idx_str) {
                                next.push(v);
                            }
                        }
                        _ => {}
                    }
                }
                current = next;
                rest = &rest[end + 1..];
                continue;
            }
        }
        let end = rest.find(['.', '[']).unwrap_or(rest.len());
        let key = rest[..end].trim();
        rest = &rest[end..];
        if key.is_empty() {
            continue;
        }
        let mut next = Vec::new();
        for cur in &current {
            match cur {
                Value::Object(map) => {
                    if key == "*" {
                        for v in map.values() { next.push(v); }
                    } else if let Some(v) = map.get(key) {
                        next.push(v);
                    }
                }
                Value::Array(arr) => {
                    if key == "*" {
                        for v in arr { next.push(v); }
                    } else if let Ok(i) = key.parse::<usize>() {
                        if let Some(v) = arr.get(i) { next.push(v); }
                    }
                }
                _ => {}
            }
        }
        current = next;
    }
    if current.is_empty() {
        EvalPayload::Text(String::new())
    } else if current.len() == 1 {
        EvalPayload::Json(current[0].clone())
    } else {
        EvalPayload::List(current.into_iter().map(|v| EvalPayload::Json(v.clone())).collect())
    }
}

// ── Default Legado Jsoup-like Chain ─────────────────────────────────────────

fn eval_default_chain(
    payload: &EvalPayload,
    rule: &str,
    prefer_html: bool,
    is_url: bool,
    base_url: &str,
) -> EvalPayload {
    let owned_doc;
    let (doc_arc, mut nodes): (Arc<Document>, Vec<NodeId>) = match payload {
        EvalPayload::Html { doc, nodes } => (Arc::clone(doc), nodes.clone()),
        EvalPayload::Text(s) => {
            owned_doc = Arc::new(Document::from(s.as_str()));
            let n = owned_doc.select("body").nodes().iter().map(|x| x.id).collect();
            (owned_doc, n)
        }
        EvalPayload::Json(v) => return EvalPayload::Text(json_val_to_string(v)),
        EvalPayload::List(items) => {
            let mut out = Vec::new();
            for it in items {
                out.push(eval_default_chain(it, rule, prefer_html, is_url, base_url));
            }
            return EvalPayload::List(out);
        }
    };

    let leading_at = rule.trim_start().starts_with('@');
    let segments: Vec<&str> = rule.split('@').map(str::trim).filter(|s| !s.is_empty()).collect();
    let seg_count = segments.len();
    for (idx, seg) in segments.into_iter().enumerate() {
        let is_last = idx + 1 == seg_count;
        match seg {
            "text" => {
                let txt = nodes
                    .iter()
                    .map(|id| dom_query::NodeRef::new(*id, &doc_arc.tree).text().to_string())
                    .filter(|s| !s.trim().is_empty())
                    .collect::<Vec<_>>()
                    .join("\n");
                return EvalPayload::Text(txt);
            }
            "ownText" => {
                let txt = nodes
                    .iter()
                    .map(|id| {
                        let nr = dom_query::NodeRef::new(*id, &doc_arc.tree);
                        let direct: Vec<String> = nr
                            .children()
                            .into_iter()
                            .filter(|c| c.is_text())
                            .map(|c| c.text().to_string())
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty())
                            .collect();
                        if !direct.is_empty() {
                            direct.join(" ")
                        } else {
                            nr.text().to_string()
                        }
                    })
                    .filter(|s| !s.trim().is_empty())
                    .collect::<Vec<_>>()
                    .join("\n");
                return EvalPayload::Text(txt);
            }
            "textNodes" => {
                let mut parts = Vec::new();
                for id in &nodes {
                    let nr = dom_query::NodeRef::new(*id, &doc_arc.tree);
                    for child in nr.children() {
                        if child.is_text() {
                            let t = child.text().to_string();
                            if !t.trim().is_empty() {
                                parts.push(t.trim().to_string());
                            }
                        }
                    }
                }
                return EvalPayload::Text(parts.join("\n"));
            }
            "html" | "all" => {
                let html = nodes
                    .iter()
                    .map(|id| dom_query::NodeRef::new(*id, &doc_arc.tree).inner_html().to_string())
                    .collect::<Vec<_>>()
                    .join("\n");
                return EvalPayload::Text(html);
            }
            "outerHtml" => {
                let html = nodes
                    .iter()
                    .map(|id| dom_query::NodeRef::new(*id, &doc_arc.tree).html().to_string())
                    .collect::<Vec<_>>()
                    .join("\n");
                return EvalPayload::Text(html);
            }
            "href" | "src" | "alt" | "title" | "content" | "value" | "data-src"
            | "data-original" | "data-lazy" | "onclick" => {
                return EvalPayload::Text(extract_attr_values(&doc_arc, &nodes, seg, is_url, base_url));
            }
            "children" => {
                let mut next = Vec::new();
                for id in &nodes {
                    let nr = dom_query::NodeRef::new(*id, &doc_arc.tree);
                    for c in nr.children() {
                        if c.is_element() {
                            next.push(c.id);
                        }
                    }
                }
                nodes = next;
            }
            _ => {
                let valid_attr_ident = is_valid_attr_name(seg);
                if is_last
                    && valid_attr_ident
                    && (leading_at
                        || seg.starts_with("data-")
                        || seg.starts_with("aria-")
                        || seg.starts_with("on"))
                {
                    return EvalPayload::Text(extract_attr_values(&doc_arc, &nodes, seg, is_url, base_url));
                }
                let prev_nodes = if is_last && valid_attr_ident && seg_count >= 2 {
                    Some(nodes.clone())
                } else {
                    None
                };
                nodes = select_default_segment(&doc_arc, &nodes, seg);
                if nodes.is_empty() {
                    if let Some(prev) = prev_nodes {
                        let attr_val = extract_attr_values(&doc_arc, &prev, seg, is_url, base_url);
                        if !attr_val.trim().is_empty() {
                            return EvalPayload::Text(attr_val);
                        }
                    }
                }
            }
        }
    }

    if prefer_html {
        EvalPayload::Html { doc: doc_arc, nodes }
    } else {
        EvalPayload::Html { doc: doc_arc, nodes }
    }
}

fn is_valid_attr_name(seg: &str) -> bool {
    let mut chars = seg.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_alphabetic() {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | ':' | '-'))
}

fn extract_attr_values(
    doc: &Document,
    nodes: &[NodeId],
    attr_name: &str,
    is_url: bool,
    base_url: &str,
) -> String {
    let mut vals = Vec::new();
    for id in nodes {
        let nr = dom_query::NodeRef::new(*id, &doc.tree);
        if let Some(v) = nr.attr(attr_name) {
            let s = v.to_string();
            if !s.trim().is_empty() {
                vals.push(if is_url || attr_name == "href" || attr_name == "src" {
                    resolve_url(base_url, s.trim())
                } else {
                    s
                });
            }
        }
    }
    vals.join("\n")
}

struct SegmentSlice<'a> {
    core: &'a str,
    excludes: Vec<isize>,
    range: Option<(Option<isize>, Option<isize>)>,
    pick: Option<isize>,
}

fn select_default_segment(doc: &Document, parents: &[NodeId], seg: &str) -> Vec<NodeId> {
    // Handle trailing index, range, or exclusion: e.g. `a.0`, `class.item.0`, `tag.span[0:1]`, `tr!0`
    let slice = parse_segment_slice(seg);
    let core = slice.core;

    let mut matched = Vec::new();
    let css_sel = if let Some(rest) = core.strip_prefix("class.") {
        format!(".{}", rest.trim().replace(' ', "."))
    } else if let Some(rest) = core.strip_prefix("id.") {
        format!("#{}", rest.trim())
    } else if let Some(rest) = core.strip_prefix("tag.") {
        rest.trim().to_string()
    } else if let Some(needle) = core.strip_prefix("text.") {
        // Text substring filter across descendants
        let nd = needle.trim();
        for pid in parents {
            let nr = dom_query::NodeRef::new(*pid, &doc.tree);
            for el in dom_query::Selection::from(nr).select("a,span,p,div,li,h1,h2,h3,h4").nodes() {
                if el.text().contains(nd) {
                    matched.push(el.id);
                }
            }
        }
        return apply_slice_spec(matched, &slice);
    } else {
        core.to_string()
    };

    for pid in parents {
        let nr = dom_query::NodeRef::new(*pid, &doc.tree);
        if let Ok(sel) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            dom_query::Selection::from(nr).select(css_sel.as_str()).nodes().iter().map(|n| n.id).collect::<Vec<_>>()
        })) {
            matched.extend(sel);
        }
    }
    apply_slice_spec(matched, &slice)
}

fn parse_exclude_tokens(inner: &str) -> Vec<isize> {
    let mut out = Vec::new();
    for tok in inner.split(',') {
        let t = tok.trim();
        if t.is_empty() {
            continue;
        }
        if let Some((a_s, b_s)) = t.split_once(':') {
            if let (Ok(a), Ok(b)) = (a_s.trim().parse::<isize>(), b_s.trim().parse::<isize>()) {
                if a <= b && (b - a) <= 500 {
                    for i in a..=b {
                        out.push(i);
                    }
                } else if a > b && (a - b) <= 500 {
                    for i in b..=a {
                        out.push(i);
                    }
                }
            }
        } else if let Ok(i) = t.parse::<isize>() {
            out.push(i);
        }
    }
    out
}

fn parse_segment_slice(seg: &str) -> SegmentSlice<'_> {
    // Trailing bracket forms: `[!0,-1]`, `[!0:2]`, `[0:1]`, `[1:]`, `[:-1]`, `[0]`
    if let Some(trimmed) = seg.strip_suffix(']') {
        if let Some(b_start) = trimmed.rfind('[') {
            let core = trimmed[..b_start].trim();
            let inner = trimmed[b_start + 1..].trim();
            if !core.is_empty() {
                if let Some(ex) = inner.strip_prefix('!') {
                    return SegmentSlice {
                        core,
                        excludes: parse_exclude_tokens(ex),
                        range: None,
                        pick: None,
                    };
                }
                if let Some((start_s, end_s)) = inner.split_once(':') {
                    let s_opt = if start_s.trim().is_empty() {
                        None
                    } else {
                        start_s.trim().parse::<isize>().ok()
                    };
                    let e_opt = if end_s.trim().is_empty() {
                        None
                    } else {
                        end_s.trim().parse::<isize>().ok()
                    };
                    if s_opt.is_some() || e_opt.is_some() {
                        return SegmentSlice {
                            core,
                            excludes: Vec::new(),
                            range: Some((s_opt, e_opt)),
                            pick: None,
                        };
                    }
                }
                if let Ok(idx) = inner.parse::<isize>() {
                    return SegmentSlice {
                        core,
                        excludes: Vec::new(),
                        range: None,
                        pick: Some(idx),
                    };
                }
            }
        }
    }
    // Shorthand exclusion without brackets: e.g. `tr!0`, `tr!0,1`, `li!0:2`
    if let Some(bang) = seg.find('!') {
        let before = seg[..bang].trim();
        let after = seg[bang + 1..].trim();
        if !before.is_empty() && !before.contains('[') && !after.is_empty() {
            let excludes = parse_exclude_tokens(after);
            if !excludes.is_empty() {
                return SegmentSlice {
                    core: before,
                    excludes,
                    range: None,
                    pick: None,
                };
            }
        }
    }
    // Dot numeric suffix e.g. `a.0`, `p.1`, `class.item.0`, `tag.span.-1`
    if let Some(dot) = seg.rfind('.') {
        let suffix = &seg[dot + 1..];
        let prefix = &seg[..dot];
        if !prefix.is_empty() {
            if let Ok(idx) = suffix.parse::<isize>() {
                return SegmentSlice {
                    core: prefix,
                    excludes: Vec::new(),
                    range: None,
                    pick: Some(idx),
                };
            }
        }
    }
    SegmentSlice {
        core: seg,
        excludes: Vec::new(),
        range: None,
        pick: None,
    }
}

fn apply_slice_spec(mut nodes: Vec<NodeId>, slice: &SegmentSlice<'_>) -> Vec<NodeId> {
    let len = nodes.len() as isize;
    if len == 0 {
        return nodes;
    }
    if !slice.excludes.is_empty() {
        let drop_pos: Vec<usize> = slice
            .excludes
            .iter()
            .filter_map(|&i| {
                let p = if i < 0 { len + i } else { i };
                if p >= 0 && p < len { Some(p as usize) } else { None }
            })
            .collect();
        nodes = nodes
            .into_iter()
            .enumerate()
            .filter(|(i, _)| !drop_pos.contains(i))
            .map(|(_, id)| id)
            .collect();
    }
    if let Some((start_opt, end_opt)) = slice.range {
        let l2 = nodes.len() as isize;
        if l2 == 0 {
            return nodes;
        }
        let norm_bound = |v: isize| -> isize {
            let p = if v < 0 { l2 + v } else { v };
            p.clamp(0, l2 - 1)
        };
        let start = start_opt.map(norm_bound).unwrap_or(0) as usize;
        let end = end_opt.map(norm_bound).unwrap_or(l2 - 1) as usize;
        if start <= end {
            return nodes.into_iter().skip(start).take(end - start + 1).collect();
        }
        return Vec::new();
    }
    if let Some(i) = slice.pick {
        let l2 = nodes.len() as isize;
        let pos = if i < 0 { l2 + i } else { i };
        if pos >= 0 && pos < l2 {
            return vec![nodes[pos as usize]];
        }
        return Vec::new();
    }
    nodes
}

fn apply_slice(nodes: Vec<NodeId>, excludes: Vec<isize>, pick: Option<isize>) -> Vec<NodeId> {
    let spec = SegmentSlice {
        core: "",
        excludes,
        range: None,
        pick,
    };
    apply_slice_spec(nodes, &spec)
}

fn eval_css_with_attr(
    payload: &EvalPayload,
    raw: &str,
    prefer_html: bool,
    is_url: bool,
    base_url: &str,
) -> EvalPayload {
    if let Some((sel, attr)) = raw.rsplit_once('@') {
        let matched = eval_default_chain(payload, sel.trim(), true, is_url, base_url);
        return eval_default_chain(&matched, attr.trim(), prefer_html, is_url, base_url);
    }
    eval_default_chain(payload, raw, prefer_html, is_url, base_url)
}

// ── HTML5ever-backed XPath Evaluator (zero libxml2 C dependency) ────────────

fn eval_xpath(payload: &EvalPayload, expr: &str, is_url: bool, base_url: &str) -> EvalPayload {
    let (doc_arc, parents): (Arc<Document>, Vec<NodeId>) = match payload {
        EvalPayload::Html { doc, nodes } => (Arc::clone(doc), nodes.clone()),
        EvalPayload::Text(s) => {
            let d = Arc::new(Document::from(s.as_str()));
            let n = d.select("html").nodes().iter().map(|x| x.id).collect();
            (d, n)
        }
        _ => return EvalPayload::Text(String::new()),
    };

    let xp = expr.trim();
    // Handle trailing /@attr or /text()
    let (path_part, terminal) = if let Some(rest) = xp.strip_suffix("/text()") {
        (rest, Some("@text"))
    } else if let Some(pos) = xp.rfind("/@") {
        (&xp[..pos], Some(&xp[pos + 1..]))
    } else {
        (xp, None)
    };

    let mut css = String::new();
    let mut text_contains: Option<String> = None;
    let mut index_pick: Option<isize> = None;
    let raw_steps: Vec<&str> = path_part
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect();
    let last_step_idx = raw_steps.len().saturating_sub(1);

    for (step_idx, raw_step) in raw_steps.iter().enumerate() {
        let (raw_tag, pred) = match raw_step.split_once('[') {
            Some((t, p)) => (t.trim(), Some(p.trim_end_matches(']').trim())),
            None => (raw_step.trim(), None),
        };
        let (sep, tag) = if let Some(sib) = raw_tag.strip_prefix("following-sibling::") {
            (" ~ ", sib.trim())
        } else {
            (" ", raw_tag)
        };
        if !css.is_empty() {
            css.push_str(sep);
        }
        css.push_str(if tag == "*" || tag.is_empty() { "*" } else { tag });
        if let Some(p) = pred {
            if let Ok(idx) = p.parse::<isize>() {
                if step_idx == last_step_idx {
                    index_pick = Some(idx - 1);
                }
            } else if p == "last()" {
                if step_idx == last_step_idx {
                    index_pick = Some(-1);
                }
            } else if let Some(cap) = Regex::new(r#"^@([a-zA-Z0-9_:\-]+)\s*=\s*['"]([^'"]*)['"]$"#)
                .ok()
                .and_then(|re| re.captures(p))
            {
                css.push_str(&format!("[{}=\"{}\"]", &cap[1], &cap[2]));
            } else if let Some(cap) = Regex::new(r#"^contains\(\s*@([a-zA-Z0-9_:\-]+)\s*,\s*['"]([^'"]*)['"]\s*\)$"#)
                .ok()
                .and_then(|re| re.captures(p))
            {
                css.push_str(&format!("[{}*=\"{}\"]", &cap[1], &cap[2]));
            } else if let Some(cap) = Regex::new(r#"^text\(\)\s*=\s*['"]([^'"]*)['"]$"#)
                .ok()
                .and_then(|re| re.captures(p))
            {
                text_contains = Some(cap[1].to_string());
            }
        }
    }

    if css.is_empty() {
        css = "*".to_string();
    }
    let mut nodes = Vec::new();
    for pid in &parents {
        let nr = dom_query::NodeRef::new(*pid, &doc_arc.tree);
        for el in dom_query::Selection::from(nr).select(css.as_str()).nodes() {
            if let Some(ref tc) = text_contains {
                if el.text().trim() != tc.as_str() {
                    continue;
                }
            }
            nodes.push(el.id);
        }
    }
    if let Some(i) = index_pick {
        nodes = apply_slice(nodes, Vec::new(), Some(i));
    }

    match terminal {
        Some("@text") => {
            let txt = nodes
                .iter()
                .map(|id| dom_query::NodeRef::new(*id, &doc_arc.tree).text().to_string())
                .filter(|s| !s.trim().is_empty())
                .collect::<Vec<_>>()
                .join("\n");
            EvalPayload::Text(txt)
        }
        Some(attr) if attr.starts_with('@') => {
            let key = &attr[1..];
            let vals: Vec<String> = nodes
                .iter()
                .filter_map(|id| {
                    dom_query::NodeRef::new(*id, &doc_arc.tree)
                        .attr(key)
                        .map(|v| {
                            let s = v.to_string();
                            if is_url || key == "href" || key == "src" {
                                resolve_url(base_url, s.trim())
                            } else {
                                s
                            }
                        })
                })
                .filter(|s| !s.trim().is_empty())
                .collect();
            EvalPayload::Text(vals.join("\n"))
        }
        _ => EvalPayload::Html { doc: doc_arc, nodes },
    }
}
