/**
 * 上游端点常量（service.js / oauth-token.js / cgi-api.js 共用）。
 * 从 service.js 顶部拆出，取值与此前完全一致。
 */
export const ORIGIN = "https://orcaterm.ai";
export const ISSUE_URL = `${ORIGIN}/cgi/api?action=OAuthIssueAccessToken`;
export const REFRESH_URL = "https://orcaterm.com/cgi/api?action=OAuthRefreshToken";
export const CGI_API = `${ORIGIN}/cgi/api`;
