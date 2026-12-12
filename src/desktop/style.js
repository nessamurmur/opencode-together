const css = `
.together-room,.together-tab{--accent:#0550ae;--ink:white;--tint:#eef3fb;--edge:#767676}
[data-color-scheme=dark] :is(.together-room,.together-tab){--accent:#79c0ff;--ink:#0b1220;--tint:#2b3445;--edge:#8b929e}
.together-label{display:inline-flex;align-items:center;gap:6px;white-space:nowrap}
.together-tab.new,.together-room .send:enabled{background:var(--accent);color:var(--ink);border-color:var(--accent)}
.together-tab.new{padding:2px 8px;border-radius:99px;font-weight:600}
[data-pane-row]:has(.together-room.solo) > [data-slot=session-chat-panel]{display:none}
[data-slot=session-review-content]:has(.together-room.solo){width:100%!important}
.together-room{
 display:flex;flex-direction:column;height:100%;min-height:0;font-size:13px;line-height:1.5;
 background:var(--v2-background-bg-layer-01,var(--background-base));color:var(--text-strong);--line:1px solid var(--border-weak-base);
 & :is(header,li,.who,.field,.hint,.divider){display:flex;align-items:center;gap:8px}
 & :is(time,small,footer p,.hint,.divider){font-size:12px;color:color-mix(in srgb,var(--text-base),var(--text-strong) 25%)}
 & button{min-height:24px;cursor:pointer;border-radius:4px}
 & button:enabled:hover{background:var(--surface-base-hover)}
 & :focus-visible{outline:2px solid var(--accent);outline-offset:2px}
 & .back,& .close{display:flex;align-items:center;gap:8px;justify-content:center}
 & .back{justify-content:start;padding:10px 16px;text-align:left}
 & .note{background:var(--tint);padding:8px 16px;font-size:12px}
 &:not(.single) :is(.back,.note),&.single .close{display:none}
 & header{padding:12px 16px 8px}
 & .views{display:flex;flex:none;gap:4px;border-bottom:var(--line);padding:0 12px}
 & .views button{flex:1;padding:6px 4px 8px;border-radius:4px 4px 0 0;border-bottom:2px solid transparent}
 & .views [aria-selected=true]{color:var(--accent);border-color:currentColor;font-weight:600}
 & .page:not([hidden]){display:flex;flex:1;min-height:0;flex-direction:column}
 & .page[hidden]{display:none}
 & .page ul{padding-top:12px}
 & .page .notice{padding:20px 16px;display:grid;gap:6px}
 & .close{width:24px;margin-left:auto;font-size:18px}
 & ul{padding:0 16px 12px;overflow:auto;max-height:min(216px,32%);border-bottom:var(--line)}
 & li{padding:2px 0}
 & .more{color:var(--accent);text-decoration:underline;text-underline-offset:2px}
 & .icon{width:20px;font-size:16px;text-align:center}
 & .identity-ring{display:grid;place-items:center;width:24px;height:24px;border-radius:50%;border:2px solid var(--person);font-size:12px;font-weight:600;flex:none}
 & .name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
 & .log{flex:1;overflow:auto;min-height:0;padding:16px;outline-offset:-2px}
 & .empty{display:grid;place-content:center;justify-items:center;gap:12px;height:100%;text-align:center;color:var(--text-base)}
 & article{border-left:3px solid var(--person);padding:4px 8px 4px 12px;border-radius:0 4px 4px 0}
 & article+article{margin-top:12px}
 & article p{margin-top:4px;white-space:pre-wrap;overflow-wrap:anywhere}
 & .mine{background:var(--tint)}
 & .divider{color:var(--accent);margin:12px 0;font-weight:600}
 & .divider:before,& .divider:after{content:"";border-top:1px solid;flex:1}
 & footer{padding:16px;border-top:var(--line)}
 & .field{align-items:end;gap:12px}
 & textarea,& .send{padding:8px;border:1px solid var(--edge);border-radius:4px;background:var(--background-base)}
 & textarea{flex:1;min-width:0;resize:none;line-height:1.5;field-sizing:content;min-height:calc(2lh + 18px);max-height:calc(6lh + 18px)}
 & .send{padding-inline:12px}
 & .send:disabled{cursor:default;color:var(--text-base)}
 & .hint{flex-wrap:wrap;gap:4px}
 & time,& .hint b{margin-left:auto;white-space:nowrap}
 & footer p,& .hint:not(:empty){margin-top:8px}
}
`

export { css }
