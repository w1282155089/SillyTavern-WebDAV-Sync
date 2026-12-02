# WebDAV 同步（酒馆独立扩展）

位置：`public/scripts/extensions/third-party/webdav-sync/`（luker 内置扩展机制，刷新页面即加载）。

## 用法

1. 刷新酒馆页面 → 扩展设置里找到「WebDAV 同步」→ 填 WebDAV 地址、用户名、密码。
   网盘目录留空时，默认同步到网盘根目录下的 `SillyTavern-WebDAV-Sync`。
2. 选同步模式，点「立即同步」（魔法棒菜单里也有「WebDAV 同步」按钮，按设置里选的模式跑）。

## 三种模式

- **本地上传覆盖云端（备份）**：只往网盘传，不动本地。本地文件相对上次同步变了就传，没变跳过。
  本地和云端相对上次都变了 → 记一次冲突，按模式本地赢，直接覆盖，汇总里会告诉你。
  本地没变、云端变了的文件，本模式不管（等拉取模式处理），汇总里也会列出来。
- **云端覆盖本地（恢复）**：从网盘下载，相对上次同步变了的就覆盖本地同名文件。本地独有的文件不动。
- **拉取云端合并到本地**：也从网盘下载，但只补本地没有的文件，本地已有的一个都不碰。
  适合把另一台设备上多出来的聊天、角色合进来，又不想动本地已有的东西。

**删除不同步**：任何一边删了文件，都不会删另一边的。

## 同步内容（可在设置里勾选）

聊天记录（含群聊）、角色卡、预设（OpenAI / instruct / context / sysprompt 等）、
设置（settings.json）、世界书、背景图、用户头像、群组。

网盘上的目录结构按分类镜像：

```
SillyTavern-WebDAV-Sync/
  characters/<头像>.png
  chats/<角色>/<文件>.jsonl
  groupChats/<群聊id>.jsonl
  groups/<id>.json
  settings/settings.json
  presets/<apiId>/<名>.json
  lorebooks/<名>.json
  backgrounds/<文件>
  avatars/<文件>
  backups/<账号>-<时间戳>.zip
```

同步状态（上次同步时每个文件的指纹）存在扩展设置里，下次同步时拿来判断哪边变了。
同步进行时会弹出带进度条的提示框：准备清单时条块来回走，清单出来后按已处理/总数推进；
整包备份时进度条也是来回走（打包耗时不固定）。

## 整包备份按钮

点「整包备份到网盘」（魔法棒菜单里也有），调酒馆自带的整包备份接口：
服务端把所选分类打成一个 zip，扩展直接把 zip 传到网盘的 `backups/` 目录。
默认包含设置、角色、聊天、世界书、预设、素材、扩展，**不含 secrets.json**；
勾选设置里的选项才会把 secrets.json（内含各渠道 API 密钥）也打进去。

恢复整包时，在酒馆设置里用自带的备份恢复功能，选网盘上下回来的 zip 导入即可。

## 实现

- `index.js`：WebDAV 客户端（MKCOL / PROPFIND / PUT / GET，Basic 认证）、
  酒馆接口（角色、聊天、预设、设置、世界书、背景、头像、群组）、同步引擎。
- 酒馆接口都走同源 fetch，登录态 cookie 自动带上；POST 带 `X-CSRF-Token`
 （`script.js` 导出的 `getRequestHeaders()`）。聊天恢复走 `/api/chats/save`
 （带 `force: true`，直接覆盖同名聊天），不用 `/api/chats/import`（它永远新建，
  会建出副本）；角色恢复走 `/api/characters/import` 传 `preserved_name` 覆盖同名卡。
- 不用斜杠命令；也不改内置代码，luker 更新不丢。

## 注意

- 账号密码只保存在酒馆 `extension_settings` 里，只发给你的 WebDAV 服务器。
  同步 settings.json 时，本扩展自己的密码字段会先去掉再上传，恢复时用本地的补回去。
  但 settings.json 里还可能有其他扩展保存的令牌（比如生图扩展的 Gitee 令牌），
  介意的话可以把「设置」这一项取消勾选。
- 用户头像恢复时服务端会用 Jimp 重新裁剪/缩放，不是原字节写回，画质可能有细微变化。
- 定时自动同步默认关闭；打开后按设置的间隔跑，页面切到后台时跳过。
- 部分 WebDAV 服务对 PROPFIND 的 Depth、中文文件名编码有自己的 quirks，
  遇到同步失败先看状态栏里的失败详情，再对着服务端的文档调。
- **跨域（CORS）要求**：扩展跑在浏览器里，直连网盘时浏览器要求网盘服务器
  回 CORS 头。坚果云不支持 CORS，浏览器直连会被拦（测试连接会报跨域错误）；
  这种情况需要给网盘套一层反向代理（自己搭个带 CORS 头的代理，或用支持 CORS
  的网盘，如自建的 OpenList / Alist / Nextcloud 并配好 CORS）。
- 整包备份的 zip 如果很大（沙盒数据约 172MB），经 Cloudflare 隧道上传会被拦
  （单请求约 100MB 上限，curl 实测 172MB 直接回 413），这时扩展会改为下载
  zip 到本地；直接连网盘（不走隧道）一般不受这个限。
