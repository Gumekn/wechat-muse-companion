# WeChat Muse Companion

微信拟人陪伴 bot + Muse 状态看板的一体化项目仓库（脱敏快照）。

## 组成

- `bot/` — 微信桥（基于社区项目 wechat-ilink-muse-bridge，MIT，见 `bot/LICENSE`）与 DeepSeek 前台 `bot/front/front.py`：独立路由分类器与直回并行预生成、九层记忆（人设/核心卡/情景/原子事实/风格/日记/信号）、四分类主动消息（任务/同步/陪伴/报警）、同步池、联网搜索、提醒与目标。
- `hooks/` — 唤醒、看守与维护调度脚本（单入口合并，崩溃自愈、断连报警）。
- `dashboard/` — Muse 状态看板（TypeScript 全栈 Space）：总览、学习三线队列与多目标、灵魂记忆层管理、大肥鱼主动性管理、动态流；编辑写回运行文件并生效。

## 架构

```
微信用户 ── iLink/ClawBot ── bot/ilink.py（轮询/发送/幂等账本）
                                  │
                    bot/front/front.py（DeepSeek 前台）
                    ├─ 日常回复 / 搜索 / 提醒 / 主动消息
                    ├─ 分类器判定转交 ── hooks 唤醒 ── Muse 本体（重活/判断层维护）
                    └─ 记忆层文件（运行时生成，不入库）
dashboard/ ── 读运行状态、编辑参数与记忆层、写回生效
```

细节见 `docs/architecture.md`，安全边界见 `docs/security.md`。

## 快速开始（概览）

1. 复制 `.env.example` 为运行时配置，填入自己的模型与搜索密钥（切勿提交）。
2. 按 `bot/` 上游文档完成微信登录绑定；登录态只保存在本地 `data/`，不入库。
3. 以 `bot/front/persona.example.md`、`profile-core.example.md` 为模板写自己的人设与核心卡。
4. 看板为 Muse Space 运行时形态（`dashboard/space.json`），依赖 `@hatch/space-sdk`，在 Muse 环境内构建运行。

## 脱敏说明

本仓库只含代码、模板与文档。真实密钥、登录态、聊天记录、记忆/画像/日记、数据库、备份、日志、审计截图与个人原图均未入库；看板种子数据已替换为示例，占位图替代原图。`.gitignore` 已覆盖上述运行时文件，后续提交前请仍做一次 secrets 扫描。
