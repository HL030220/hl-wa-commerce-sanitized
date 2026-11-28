const dashboardModulePath = "/node_modules/@medusajs/dashboard/dist/"

// 仅调整框架现有界面的外观，保留原有路由、筛选和订单操作。
const adminStyles = `
  nav a[href^="/app/"] { min-height: 36px; padding: 4px 8px; border-radius: 8px; font-size: 14px; }
  nav a[aria-current="page"] { background: #174b2c !important; color: #fff !important; box-shadow: none !important; }
  nav a[aria-current="page"] svg { color: #fff !important; }
  nav a:not([aria-current="page"]):hover { background: #eceeeb; }
  nav a:focus-visible, main a:focus-visible, main button:focus-visible, main input:focus-visible { outline: 2px solid #276640 !important; outline-offset: 2px; }
  main:has(th[data-table-header-id="display_id"]) { background: #fff; }
  main:has(th[data-table-header-id="display_id"]) > div { padding: 24px; }
  main div:has(> h1):has(~ div th[data-table-header-id="display_id"]) { padding: 20px 24px; }
  main div:has(> h1):has(~ div th[data-table-header-id="display_id"]) h1 { font-size: 28px; line-height: 36px; color: #171b18; }
  table:has(th[data-table-header-id="display_id"]) { font-size: 14px; color: #252b27; }
  table:has(th[data-table-header-id="display_id"]) th { height: 48px; color: #343a36; background: #f1f2f0; }
  table:has(th[data-table-header-id="display_id"]) td { height: 64px; }
  table:has(th[data-table-header-id="display_id"]) tbody td:first-child span { color: #174b2c; font-weight: 600; }
  table:has(th[data-table-header-id="display_id"]) tbody tr:hover td { background: #f6f8f5; }
  table:has(th[data-table-header-id="display_id"]) tbody tr:has([data-row-link]:focus-visible) td { background: #edf4ed; }
  @media (max-width: 767px) { main:has(th[data-table-header-id="display_id"]) > div { padding: 12px; } }
`

function replaceDashboardBrand(code: string, id: string) {
  if (!id.replaceAll("\\", "/").includes(dashboardModulePath)) return
  // 只处理包含翻译、页面标题或导入示例的模块，也覆盖紧邻中日韩文字的品牌和其他语言的变格。
  if (!code.includes("Welcome to Medusa") && !code.includes("Medusa Coffee Mug")) return
  const branded = code.replace(
    /Medus(?:aan?|an|ou|ie|a|e|i|u|y|\\xE1(?:ban|t)|\\u0119)(?:[ \t]*Admin)?\b|Meduzy\b/g,
    "HL",
  )
  if (branded !== code) return { code: branded, map: null }
}

export const adminBrand = {
  name: "hl-admin-brand",
  transform: replaceDashboardBrand,
  transformIndexHtml: { order: "post" as const, handler: () => [
    { tag: "title", children: "HL", injectTo: "head" as const },
    { tag: "style", attrs: { id: "hl-admin-style" }, children: adminStyles, injectTo: "head" as const },
  ] },
}

export const adminBrandOptimizer = {
  name: "hl-admin-brand-optimizer",
  transform: replaceDashboardBrand,
}
