# OAuth 授权承接页

独立的 sub2api OAuth 授权页，部署在 gaotk.com 的 `/oauth/authorize` 路由下。

## 页面行为

1. 从 URL 读取 `client_id` / `redirect_uri` / `state`
2. 从 localStorage 读取 sub2api 登录后的 `auth_token`
3. 未登录则跳转 `/login?redirect=/oauth/authorize?...`
4. 已登录则调用 `/api/v1/auth/me` 校验 token 并展示账号
5. 用户点击「授权并登录」后，POST 调用 `/api/v1/oauth/authorize`
6. 拿到 `redirectUrl` 后整页跳转回 Skoob
7. 用户点击「拒绝」后跳回 `redirect_uri?error=access_denied&state=...`

## sub2api 后端需要提供的 JSON 授权接口

`POST /api/v1/oauth/authorize`

请求头：

```http
Authorization: Bearer <sub2api JWT>
Content-Type: application/json
```

请求体：

```json
{
  "client_id": "skoob",
  "redirect_uri": "https://skoob.ai-ni.com/api/v1/account/oauth/callback",
  "state": "uuid"
}
```

成功响应：

```json
{
  "code": 0,
  "data": {
    "redirectUrl": "https://skoob.ai-ni.com/api/v1/account/oauth/callback?code=xxx&state=uuid"
  }
}
```

失败响应：

```json
{
  "code": 401,
  "message": "invalid client credentials"
}
```

## 部署

把本目录放到 sub2api 前端静态目录，并配置路由：

```txt
/oauth/authorize -> oauth-authorize/index.html
```

Skoob 服务端环境变量：

```env
SKOOB_OAUTH_AUTHORIZE_PATH=/oauth/authorize
SKOOB_PUBLIC_BASE_URL=https://skoob.ai-ni.com
SKOOB_SUB2API_URL=https://gaotk.com
```
