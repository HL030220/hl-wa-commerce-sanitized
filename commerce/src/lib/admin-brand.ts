const dashboardModulePath = "/node_modules/@medusajs/dashboard/dist/"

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
  transformIndexHtml: { order: "pre" as const, handler: () => [{ tag: "title", children: "HL" }] },
}

export const adminBrandOptimizer = {
  name: "hl-admin-brand-optimizer",
  transform: replaceDashboardBrand,
}
