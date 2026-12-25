/** 「插件更新」 page; reuses the 「更新 CLI」 page and settings layout tokens. */
export const customUpdateStyles = `
.cwn-plugin-update-facts{display:flex;flex-direction:column}
.cwn-plugin-update-fact{display:flex;align-items:flex-start;gap:var(--cwn-settings-column-gap);padding:12px 0;font-size:var(--cwn-settings-label-size);line-height:var(--cwn-settings-label-line);color:var(--dsw-alias-label-primary)}
.cwn-plugin-update-fact+.cwn-plugin-update-fact{border-top:var(--cwn-settings-border)}
.cwn-plugin-update-key{flex:0 0 148px;color:var(--dsw-alias-label-tertiary)}
.cwn-plugin-update-value{flex:1;min-width:0;overflow-wrap:anywhere}
.cwn-plugin-update-path{font-family:var(--cwn-update-mono);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.cwn-plugin-update-block{display:flex;flex-direction:column;gap:6px;margin:4px 0 0}
.cwn-plugin-update-files{margin:0}
.cwn-plugin-update-files code{font-family:var(--cwn-update-mono);font-size:12px;line-height:18px;overflow-wrap:anywhere}
.cwn-update-log.cwn-plugin-update-log{margin-top:8px}
@media(max-width:640px){.cwn-plugin-update-fact{flex-direction:column;gap:2px}.cwn-plugin-update-key{flex-basis:auto}}
`
