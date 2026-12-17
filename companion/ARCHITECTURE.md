# 同伴的工具和渠道

本文路径以 `companion/src/` 为基准。宿主只加载同伴的插件入口和打包产物。构建时可复用同一仓库中「伙伴」的协议客户端，运行时各自持有工作区、名册、凭据和连接。

## 从哪里改

| 要改的行为 | 入口 | 分工 |
| --- | --- | --- |
| 插件启停 | `index.ts`、`roster-api.ts`、`cleanup.ts` | 启动失败和热卸载都逆序释放资源。等待进行中的会话打开操作结束，再关闭名册。 |
| 工具 | `tools/sessions.ts`、`scoped-tool.ts`、`tools/names.ts` | 合并注册、限定可见性、执行时复验。工具名也用于历史会话和 PTC。 |
| 配置和连接 | `channels.ts`、`channel-accounts.ts`、`channel-store.ts` | 管理实例、互斥更新、保存配置和凭据。按伙伴和平台查询一条连接，只有需要列表时才读多条。 |
| 协议 | `channel-adapters/` | `definition.ts` 只放平台和能力数据。人员档案、日记等仅读取这些数据。`registry.ts` 将平台映射到协议工厂。 |
| 消息投递 | `channel-transport.ts`、`channel-runtime.ts`、`channel-runtime/` | 前者绑定远端身份和单次发送许可。运行时编排会话与回复，收件、上下文、群历史和发件各自处理。 |

## 新增工具

1. 在 `tools/names.ts` 加稳定名称，明确后台能否使用。只有父会话能执行的操作加入 `parentTools`。
2. 用 `scopedTool` 声明输入、返回值和授权函数。声明阶段只看当前会话和已持有的授权，执行阶段复验当前轮次、有效期和账号。避免在工具枚举时读取凭据或新建网络连接。
3. 从 `turn-work.ts` 或 `identity.ts` 向共享的 `SessionTools` 添加工具。DSH 0.3 使用一个按会话过滤的工具来源，0.2 使用带条件的单项注册。工具服务迟到时基础会话仍能启动。卸载后旧句柄失效。
4. 用 `scoped-tool.test.mjs` 和 `turn-work-rc1.test.mjs` 核对普通轮次、PTC、后台子任务、授权撤回和重新加载。

## 新增聊天渠道

在 `channel-adapters/definition.ts` 声明能力和重连参数，按 `protocol.ts` 实现协议，并在 `registry.ts` 注册。只有真实支持的渠道才能声明群聊、私聊通知或附件能力。登录、目录查询等平台专属操作放在对应适配器旁，参考 `wechat-login.ts` 和 `qq-management.ts`。

**收件** 由协议把平台事件转成 `Incoming`。共享传输层核对连接，`inbox.ts` 再检查当前绑定、群策略、角色状态和去重回执。QQ 群聊和私聊有独立队列。连接替换时旧队列不再接收新任务。主会话和群会话继续由 DSH 处理。

**附件接收** 由 QQ 和微信协议生成延迟读取函数。群聊上下文只使用文字或类型提示。通过收件检查后，`channel-runtime/incoming-media.ts` 读取一次附件并清理文件名。原生会话使用 DSH 同一会话的上传回执，逐一核对实际写入的附件引用后才允许渠道回复。群消息重新投影和后台任务仅使用本轮引用。接收附件不授予工具权限，发送文件的开关单独控制。

**QQ 群路由** 由 `channel-adapters/qq-events.ts` 处理本地筛选结果。本人获准的普通发言、续聊和灰区候选直接进入 `native-group.ts`。首位回应者将核验过的本人身份绑定到本轮，`turn-work.ts` 在执行时复验连接和群授权。群友、接力伙伴和后续回应者不获得工具。群友可沉默的轮次先生成一次无工具答复，有内容时才送入群会话。

**发言归属** 在同一连接和群内按消息 ID 核实引用作者，分段文字的回执通过 `channel-adapters/qq-receipts.ts` 关联同一轮。`qq-attention.ts` 对收到当时的群记录做快照。投影时只传临时编号和已检查的公开文字。时间线的成员行标作者，同伴行标收件人，原话位置指向同一份摘录。BGE 输出关联线索，不能替换作者、收件人或授权。同步降级和异步结果参加同一批筛选。

**群聊输入** 由 `group-dialogue.ts` 排列历史和当前发言，`conversation-time.ts` 以角色时区标记时间。收藏表情候选等附加资料排在前面。确认的回复才有行号关联。语义分类结果只影响是否进入会话，模型看不到本地猜测的对话对象。可沉默与发言人授权各自判断，保留本人操作工具、后台委派及回执的原有范围。

**后台委派** 由 `turn-work.ts` 检查签名、开关和工具可见性。`background-request.ts` 只核对本人提及后台却得到纯文字的首轮。群聊指代只参考本群同一发言人的摘录。核对结果仍由宿主工具、审批和原生后台执行，渠道按原收件地址回传。

**发件** 从 `outbox.ts` 进入同一传输层。微信的文字与附件按批次发送。后台结果沿用原消息预留的收件人。主动通知由 `channel-notify.ts` 解析本人私聊目标，固定渠道失效时不会改送其他账号。区分未尝试、已送达和结果未知，避免对结果未知的消息自动重发。

**存储** 保存连接时先验证账号。凭据留在 DSH 凭据库，名册保存引用。若名册保存失败，恢复此前的凭据。新增渠道需要分别测试停用、换绑、热更新、重复回执、配置版本冲突和离线状态。现有用例见 `channel-settings.test.mjs`、`channel-adapters.test.mjs`、`channel-runtime-pipeline.test.mjs` 和 `channel-notify.test.mjs`。

## 内容平台和语音

本人在 DSH 主会话、直连 QQ 私聊和已授权的 QQ 群会话中可用 `companions_qq` 和 `companions_bilibili`。群聊无需开启私聊直连。B 站也支持直连微信私聊。`bilibili/index.ts` 按同伴的现有设置提供授权，后台只继承排队的工具。`bilibili/activity.ts` 沿用已有闲时调度，浏览热门、点赞、评论分开授权。登录、投稿和上传状态由对应账号管理。群聊收件队列不会轮询 B 站。

通用语音按 `tts/store.ts` 的服务和渠道分配选择提供方。`tts/delivery.ts` 在合成或发送前登记回执。`channel-runtime/outbox.ts` 仅为经过核验的来信生成本轮 `VoiceTurn`。`companions_voice_reply` 使用原路由发送，回执不明确时结束本次投递。本人在已授权的 QQ 群中也能请求合成语音，群内不发送本地录音文件。QQ 原生语音仍独立处理。试听仅返回音频，前端在离开时释放临时对象。

| 旧版数据 | 导入规则 |
| --- | --- |
| `channel.bilibili`、`channel.bilibiliActivity` | 导入权限偏好后总开关关闭。旧操作记录仅供查看，登录信息不迁移。 |
| `ttsProfiles` | 复用旧版 `voice/domain.ts` 的 BreezeBlue、OpenAI 和自定义 HTTP 参数。可用密钥通过 DSH 凭据库生成独立记录，缺失时提示补填。 |
| `channel.tts`、`channel.ttsReceipts` | 迁入服务引用和音色，新增分配保持关闭，已有分配不覆盖。旧 `weixin` 对应 `wechat`。不复用原回执或重投历史音频。 |

`legacy-import.ts` 的 `visitLegacy` 验证原工作区清单。导入、查看和保存均不触发登录、合成或投稿。覆盖测试见 `test/bilibili.test.mjs`、`test/tts.test.mjs`、`test/channel-runtime.test.mjs` 和 `test/turn-work-rc1.test.mjs`。
