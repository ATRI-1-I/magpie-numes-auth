# CHANGELOG

## 0.1.2

- 无上限 key（`GET /key` 返回 `limit: null`）补一个 `used: 0` 的「key 额度」窗口（显示「无限额度」），让 magpie 把它当成已知额度参与路由排序，不再因 `unknown` 被排到所有有读数账号后面。

## 0.1.1

- 模型列表按「免费优先」排序。magpie 对没人挑过的列表只露出前 24 个，而账号没额度时每个付费模型都回 402 —— 唯一的 `:free` 模型原本排在第 200 多位，看起来就像整个 provider 坏了。现在它排第一。

## 0.1.0

首个版本。

- **浏览器登录**：Numes 自己的 Keycloak 设备码授权（`numes-cli-device` 客户端），批准后自动在账号里建一把 `magpie YYYY-MM-DD` 推理 key，并回读 `GET /key` 确认可用。
- **粘贴 key**：已有的 `sk-` / `mk-` 直接填，作为第二个登录方式。
- **实时模型表**：`GET /models` 拉这个 key 现在能调的模型，`author/slug` 转成 magpie 不冲突的 key，真实 id 走 `api.id`；图片/embedding 这类非文本输出的条目跳过。
- **免费标注**：`:free` 端点或 prompt/completion 都为 0 的模型标 `free`，进 Free first 路由；不从倍率反推。
- **价格**：Numes 的「每 token」换算成 magpie 的「每百万 token」，含缓存读/写。
- **额度**：`GET /key` 的限额与用量上卡片；带限额的算进度条 + 下次 UTC 重置时间，没限额的只显示数字。
- **管理 key**：`mk-` 额外读 `/credits` 显示账户余额。
- **会话粘性**：`X-Session-Id` 传 magpie 的 session id，同一段对话留在同一个上游，prompt 缓存能命中。
- 16 项离线测试（`node test.mjs`），fetch 打桩，不需要 key。
