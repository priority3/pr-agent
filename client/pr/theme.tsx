/* 作用域主题变量 + 动画。明暗看 <html data-pr-theme>(由 theme-mode.ts 定),不依赖全局 shadcn 令牌。
   动画语言(参考 Shiro):spring 贝塞尔 --pr-spring 负责入场/按压,expo-out --pr-ease 负责位移。 */
export function PrThemeStyle() {
  return (
    <style>{`
.pr{
  --pr-bg:#ffffff; --pr-text:#111114; --pr-text-2:#545456;
  --pr-muted:#707072; --pr-line:#ececee; --pr-line-strong:#e0e0e3;
  --pr-ai-bg:#f1f1f3; --pr-ai-text:#111114; --pr-user-bg:#141417; --pr-user-text:#f7f7f8;
  /* 改版后:AI 回复不再用气泡底色,用户消息降为浅灰小卡(见 MessageList 顶部说明) */
  --pr-user-card:#f4f4f5;
  --pr-accent:#a3e635; --pr-accent-ink:#1a2e05; --pr-sel:#f0f0f2;
  --pr-strip:#c9c9cf; --pr-strip-on:#5c8a12;
  --pr-danger:#d92d20; --pr-danger-bg:rgba(217,45,32,.08);
  --pr-glass:rgba(255,255,255,.78);
  --pr-skel-a:#f1f1f3; --pr-skel-b:#e4e4e8;
  /* 安全区走变量而不是内联 env():calc(72px + env(…)) 在不认识 env() 的浏览器里是整条声明作废
     (padding 直接归 0,内容钻到顶栏底下),经变量兜底后最差也只是没有刘海留白。 */
  --pr-safe-top:0px; --pr-safe-bottom:0px;
  --pr-spring:cubic-bezier(.34,1.56,.64,1); --pr-ease:cubic-bezier(.16,1,.3,1);
  color-scheme:light;
  -webkit-tap-highlight-color:transparent;
}
html[data-pr-theme="dark"] .pr{
  --pr-bg:#0b0b0d; --pr-text:#f2f2f4; --pr-text-2:#a0a0a8;
  --pr-muted:#969698; --pr-line:#232327; --pr-line-strong:#2c2c31;
  --pr-ai-bg:#1c1c20; --pr-ai-text:#f2f2f4; --pr-user-bg:#ededf0; --pr-user-text:#141417;
  --pr-user-card:#1e1e23;
  --pr-accent:#a3e635; --pr-accent-ink:#16240a; --pr-sel:#1c1c20;
  --pr-strip:#4a4a52; --pr-strip-on:#a3e635;
  --pr-danger:#ff6b63; --pr-danger-bg:rgba(255,107,99,.12);
  --pr-glass:rgba(11,11,13,.72);
  --pr-skel-a:#1c1c20; --pr-skel-b:#26262c;
  color-scheme:dark;
}
@supports (padding:env(safe-area-inset-top)){
  .pr{--pr-safe-top:env(safe-area-inset-top);--pr-safe-bottom:env(safe-area-inset-bottom)}
}
.pr ::selection{background:rgba(163,230,53,.4)}
.pr .pr-glass{background:var(--pr-glass);backdrop-filter:blur(16px) saturate(1.5);-webkit-backdrop-filter:blur(16px) saturate(1.5)}
.pr-backdrop{background:rgba(0,0,0,.32);backdrop-filter:blur(2px);-webkit-backdrop-filter:blur(2px);transition:opacity .3s ease}
.pr-drawer{transition:transform .38s var(--pr-ease);box-shadow:8px 0 32px rgba(0,0,0,.14)}
.pr .pr-input::placeholder{color:var(--pr-muted)}
.pr .pr-markdown{min-width:0;color:var(--pr-ai-text)}
.pr .pr-markdown .markstream-react{--code-bg:var(--pr-bg);--code-fg:var(--pr-ai-text);--code-border:var(--pr-line-strong);--link-color:var(--pr-ai-text);font:inherit;color:inherit;content-visibility:visible;contain-intrinsic-size:auto}
.pr .pr-markdown .paragraph-node{margin:.6em 0;line-height:inherit}
.pr .pr-markdown .heading-1,.pr .pr-markdown .heading-2,.pr .pr-markdown .heading-3,.pr .pr-markdown .heading-4,.pr .pr-markdown .heading-5,.pr .pr-markdown .heading-6{margin-top:.7em;margin-bottom:.35em}
.pr .pr-markdown .paragraph-node:first-child,.pr .pr-markdown .heading-node:first-child,.pr .pr-markdown .list-node:first-child{margin-top:0}
.pr .pr-markdown .paragraph-node:last-child,.pr .pr-markdown .heading-node:last-child,.pr .pr-markdown .list-node:last-child{margin-bottom:0}
.pr .pr-markdown .inline-code{background:var(--pr-bg);color:inherit}
.pr .pr-composer{background:var(--pr-bg);border:1px solid var(--pr-line);transition:border-color .2s}
/* 聚焦不发绿光:只把描边压深一格。绿色留给状态与勾选,不当焦点装饰用 */
.pr .pr-composer:focus-within{border-color:var(--pr-text-2)}
.pr .pr-plus{transition:transform .3s var(--pr-spring),opacity .18s}
.pr .pr-plus-open{transform:rotate(45deg)}
.pr .pr-plus-open:active{transform:rotate(45deg) scale(.9)}
.pr-menu{transform-origin:0 100%}
.pr .pr-tap{transition:transform .25s var(--pr-spring),opacity .18s,background-color .18s}
.pr .pr-tap:active{transform:scale(.9)}
.pr .pr-row{animation:prRise .4s var(--pr-ease) both;transition:background-color .2s,transform .25s var(--pr-spring)}
.pr .pr-row:active{transform:scale(.98)}
.pr .pr-send{transition:transform .35s var(--pr-spring),opacity .2s,background-color .2s}
.pr .pr-send:disabled{opacity:.35;transform:scale(.86)}
.pr .pr-send:not(:disabled):active{transform:scale(.88)}
.pr-dot-solid{width:6px;height:6px;border-radius:9999px;display:inline-block}
.pr-pulse{animation:prPulse 1.1s ease-in-out infinite}
@keyframes prPulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.4;transform:scale(.7)}}
.pr .pr-dot{width:6px;height:6px;border-radius:9999px;background:var(--pr-muted);display:inline-block;animation:prBounce 1.2s infinite ease-in-out}
.pr .pr-dot:nth-child(2){animation-delay:.15s}
.pr .pr-dot:nth-child(3){animation-delay:.3s}
@keyframes prBounce{0%,80%,100%{opacity:.25;transform:translateY(0)}40%{opacity:1;transform:translateY(-3px)}}
.pr-msg{animation:prIn .5s var(--pr-spring) both}
/* 入场只做轻微位移,不再叠 scale:缩放弹跳在长列表里会显得吵(改版同批) */
@keyframes prIn{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
/* 元信息行 / 勾选条目:数字统一等宽,避免时长跳动时整行左右抖 */
.pr .pr-meta{font-variant-numeric:tabular-nums;letter-spacing:.2px}
.pr .pr-check{padding:11px 0;transition:background-color .2s ease,opacity .2s ease}
.pr .pr-check:active{background:var(--pr-sel)}
.pr .pr-tick{flex:none;width:15px;height:15px;margin-top:2px;border-radius:9999px;border:1px solid var(--pr-line-strong);display:inline-flex;align-items:center;justify-content:center;transition:background-color .18s ease,border-color .18s ease,transform .25s var(--pr-spring)}
.pr .pr-tick svg{opacity:0;transition:opacity .15s ease}
.pr .pr-tick[data-on="1"]{background:var(--pr-accent);border-color:var(--pr-accent);transform:scale(1.06)}
.pr .pr-tick[data-on="1"] svg{opacity:1}
.pr-thread-in{animation:prFade .35s ease-out both}
@keyframes prFade{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
.pr-rise{animation:prRise .6s var(--pr-ease) both}
@keyframes prRise{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}
.pr-pop{animation:prPop .35s var(--pr-spring) both}
@keyframes prPop{from{opacity:0;transform:scale(.8)}to{opacity:1;transform:none}}
.pr-breath{animation:prBreath 4.5s ease-in-out infinite}
@keyframes prBreath{0%,100%{transform:scale(1)}50%{transform:scale(1.05)}}
.pr-spin{animation:prSpin .8s linear infinite}
@keyframes prSpin{to{transform:rotate(360deg)}}
.pr-scroll{scrollbar-width:none}
.pr-scroll::-webkit-scrollbar{display:none}
/* 历史加载骨架:与气泡同形,微光扫过 */
.pr .pr-skel{background:linear-gradient(90deg,var(--pr-skel-a) 25%,var(--pr-skel-b) 37%,var(--pr-skel-a) 63%);background-size:400% 100%;animation:prShimmer 1.5s ease infinite}
@keyframes prShimmer{0%{background-position:100% 50%}100%{background-position:0 50%}}
/* 「回到底部 / 新消息」悬浮胶囊:只在用户离开底部时出现 */
.pr .pr-jump{background:var(--pr-glass);border:1px solid var(--pr-line-strong);backdrop-filter:blur(12px) saturate(1.4);-webkit-backdrop-filter:blur(12px) saturate(1.4);box-shadow:0 4px 16px rgba(0,0,0,.12);color:var(--pr-text-2)}
/* 复制按钮:常驻但极低存在感,点后变对勾 */
.pr .pr-copy{color:var(--pr-muted);opacity:.6}
.pr .pr-copy:active{opacity:1}
/* ── 记录 / 详情 / 设置三页的元件 ───────────────────────────────────────
   规矩和对话页一致:用线不用卡片、数字等宽、彩色只表状态。
   列表行 .pr-lrow 常被 <button> 复用 → 必须显式清掉浏览器默认 border/background/
   border-radius,否则每行会多出一圈圆角框(pr-ui 模板里踩过同一个坑)。 */
.pr .pr-lrow{display:flex;width:100%;align-items:flex-start;gap:12px;padding:12px 0;border:0;border-radius:0;background:transparent;border-bottom:1px solid var(--pr-line);text-align:left;color:inherit;transition:background-color .2s}
.pr .pr-lrow:active{background:var(--pr-sel)}
/* 行首的类型标记:26px 方角小格,不抢标题 */
.pr .pr-mark{flex:none;width:26px;height:26px;border-radius:8px;display:inline-flex;align-items:center;justify-content:center;font-size:11px;font-weight:600;background:var(--pr-sel);color:var(--pr-text-2)}
.pr .pr-num{font-variant-numeric:tabular-nums}
/* 分组标题:11px/600,靠留白分段,不加底色不加线 */
.pr .pr-grp{margin:24px 0 2px;font-size:11px;font-weight:600;letter-spacing:.04em;color:var(--pr-text-2)}
.pr .pr-grp:first-child{margin-top:4px}
/* 周柱图:墨色柱 + 今天一根强调色。柱宽要明显窄于柱高,否则七天等量时看着像七个方块 */
.pr .pr-bars{display:flex;gap:6px;height:56px;margin-top:14px}
.pr .pr-bar-col{flex:1;display:flex;align-items:flex-end;justify-content:center;height:100%}
.pr .pr-bars i{width:100%;max-width:16px;border-radius:2px;background:var(--pr-line-strong);min-height:3px;transition:height .5s var(--pr-ease)}
.pr .pr-bars i.on{background:var(--pr-accent)}
.pr .pr-bars-x{display:flex;gap:6px;margin-top:6px;font-size:10px;color:var(--pr-muted)}
.pr .pr-bars-x span{flex:1;text-align:center}
/* 路线图下面的每公里配速柱:竖着滑还是滚聊天,横着滑才是挑公里 */
.pr .pr-strip{touch-action:pan-y;cursor:pointer;color:var(--pr-muted);border-radius:6px}
.pr .pr-strip:focus{outline:none}
.pr .pr-strip:focus-visible{outline:2px solid var(--pr-text-2);outline-offset:3px}
.pr .pr-strip i{width:62%;max-width:16px;border-radius:2px 2px 0 0;background:var(--pr-strip);transition:background-color .15s}
.pr .pr-strip [data-on="1"]{color:var(--pr-text);font-weight:600}
.pr .pr-strip [data-on="1"] i{width:86%;background:var(--pr-accent);box-shadow:0 0 0 1px var(--pr-strip-on)}
/* 图上的小按钮和全屏弹层 */
.pr .pr-map-btn{display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;border-radius:10px;background:var(--pr-glass);border:1px solid var(--pr-line-strong);color:var(--pr-text);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px)}
.pr .pr-map-dialog::backdrop{background:rgba(0,0,0,.4)}
/* 表格:去竖线、数字右对齐等宽、行高靠 1px 线切 */
.pr .pr-table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
.pr .pr-table th{font-size:11px;font-weight:600;color:var(--pr-text-2);text-align:left;padding:0 0 8px;border-bottom:1px solid var(--pr-line-strong)}
.pr .pr-table td{padding:9px 0;border-bottom:1px solid var(--pr-line);font-size:13px;color:var(--pr-text)}
.pr .pr-table tr:last-child td{border-bottom:0}
.pr .pr-table .is-num{text-align:right}
.pr .pr-caption{font-size:11px;font-weight:600;color:var(--pr-text-2);margin:26px 0 8px}
/* 点开才看的一组(体检报告的科室) */
.pr .pr-fold summary{list-style:none;cursor:pointer}
.pr .pr-fold summary::-webkit-details-marker{display:none}
.pr .pr-fold-mark{color:var(--pr-muted);transition:transform .2s var(--pr-ease)}
.pr .pr-fold[open] .pr-fold-mark{transform:rotate(90deg)}
/* 排队的消息:手指点得准的小文字按钮 */
.pr .pr-queue{background:var(--pr-bg);border:1px solid var(--pr-line-strong)}
.pr .pr-queue-act{display:inline-flex;align-items:center;justify-content:center;flex:none;min-width:34px;height:34px;padding:0 7px;border-radius:8px;font-size:12px;color:var(--pr-text-2)}
.pr .pr-queue-act:active{background:var(--pr-sel)}
.pr .pr-queue-act:disabled{opacity:.4}
/* 按钮:主按钮深色实心,强调色不当按钮底色 */
.pr .pr-btn{display:inline-flex;align-items:center;justify-content:center;height:34px;padding:0 14px;border-radius:9px;border:1px solid var(--pr-line-strong);background:transparent;color:var(--pr-text);font-size:13px;transition:transform .25s var(--pr-spring),opacity .2s}
.pr .pr-btn:active{transform:scale(.97)}
.pr .pr-btn-primary{background:var(--pr-text);border-color:var(--pr-text);color:var(--pr-bg)}
.pr .pr-btn-danger{color:var(--pr-danger);border-color:var(--pr-danger)}
.pr .pr-btn:disabled{opacity:.45}
/* 几选一的分段控件(设置页的主题) */
.pr .pr-seg{display:inline-flex;gap:2px;padding:2px;border-radius:10px;background:var(--pr-sel)}
.pr .pr-seg button{height:30px;padding:0 11px;border-radius:8px;font-size:12px;color:var(--pr-text-2);transition:background-color .18s,color .18s}
.pr .pr-seg button[aria-checked="true"]{background:var(--pr-bg);color:var(--pr-text);font-weight:500;box-shadow:0 0 0 1px var(--pr-line-strong)}
@media (prefers-reduced-motion:reduce){
  .pr *,.pr-backdrop,.pr-drawer{animation-duration:.01ms !important;transition-duration:.01ms !important}
}
`}</style>
  )
}
