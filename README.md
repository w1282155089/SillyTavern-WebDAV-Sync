# 云端同步（酒馆独立扩展）

位置：`public/scripts/extensions/third-party/webdav-sync/`（luker 内置扩展机制，刷新页面即加载）。

## 用法

1. 刷新酒馆页面 → 扩展设置里找到「云端同步」→ 先选备份渠道：
   WebDAV 就填地址、用户名、密码（网盘目录留空时默认同步到网盘根目录下的
   `SillyTavern-WebDAV-Sync`）；GitHub 就填仓库（owner/repo）、分支、PAT，
   仓库内目录留空默认 `SillyTavern-Backup`。
2. 选同步模式，点「立即同步」（魔法棒菜单里也有「云端同步」按钮，按设置里选的渠道和模式跑）。

## 三种模式

- **本地上传覆盖云端（备份）**：只往网盘传，不动本地。本地文件相对上次同步变了就传，没变跳过。
  本地和云端相对上次都变了 → 记一次冲突，按模式本地赢，直接覆盖，汇总里会告诉你。
  本地没变、云端变了的文件，本模式不管（等拉取模式处理），汇总里也会列出来。
- **云端覆盖本地（恢复）**：从网盘下载，相对上次同步变了的就覆盖本地同名文件。本地独有的文件不动。
- **拉取云端合并到本地**：也从网盘下载，但只补本地没有的文件，本地已有的一个都不碰。
  适合把另一台设备上多出来的聊天、角色合进来，又不想动本地已有的东西。

另外两个勾选可以把上传/下载单独改成合并（默认不勾 = 全部覆盖）：

- **上传时只传云端没有的文件**：勾上后，上传模式只传云端没有的文件，云端已有的不覆盖。
- **下载时只下载本地没有的文件**：勾上后，下载模式只下本地没有的文件，本地已有的不覆盖（和上面的合并模式一个效果）。

**同步删除**（默认勾上）：本地删了文件，同步时云端也删；云端删了文件，同步时本地也删。只针对曾经同步过的文件；合并模式下不删；settings.json 永远不删。

## 同步内容（可在设置里勾选）

聊天记录（含群聊）、角色卡、预设（OpenAI / instruct / context / sysprompt 等）、
设置（settings.json）、世界书、背景图、用户头像、群组。

网盘上的目录结构按酒馆服务端目录树镜像（`data/<账号>/…`，默认是当前登录的账号；设置里填了「远端账号」就用填的）：

```
SillyTavern-WebDAV-Sync/
  data/
    <账号>/
      characters/<头像>.png
      chats/<角色>/<文件>.jsonl
      group chats/<群聊id>.jsonl
      groups/<id>.json
      settings.json
      OpenAI Settings/<名>.json
      worlds/<名>.json
      backgrounds/<文件>
      User Avatars/<文件>
      backups/<账号>-<时间戳>.zip
```

预设按磁盘上的文件夹名放（OpenAI 预设在 `OpenAI Settings/`，Kobold 在
`KoboldAI Settings/`，以此类推）；世界书在 `worlds/`，群聊在 `group chats/`，
头像在 `User Avatars/`，都和服务端磁盘上的名字一致。

同步不了的部分（浏览器扩展只能通过接口取当前账号自己的数据）：
- `config.yaml`、`README.md`、`data/_cache`、`data/_css`、`data/_errors`、
  `data/_storage`、`data/_uploads`、`data/heartbeat.json`：没有接口能从浏览器读到。
- `data/cookie-secret.txt`：会话签名密钥，绝对不能备份出去。
- `data/default-user/`：别的账号的数据，接口会拦（403），只能用那个账号登录再同步。

TT 酒馆（TauriTavern）注意：它没有提供 `/api/presets/list`（到最新版也没有），
2.5.0 之前也没有 `/api/worldinfo/list`。拉取不受影响（文件直接从云端下载写回），
但从 TT 上传预设/世界书不可用（列不出本地有哪些）；世界书可以把 TT 升到 2.5.0
及以上解决，预设目前只能等 TT 补接口。整包恢复接口 `/api/users/restore-backup`
在 TT 上也没有，整包备份只能备不能恢复。角色导入时 `preserved_name` 必须带 `.png` 后缀（TT 校验要求，不带会报 invalid preserved_name；酒馆收到后会自己去掉后缀）。

迁移注意（v1.2.0 起）：v1.1.0 以前的备份在老路径（`characters/`、`chats/`……）下，
新版第一次同步会把全部文件按新路径重新传一遍，老路径的文件留在网盘上不动
（老路径文件不会自动清理——同步删除只认新路径的记录）；老备份仍能用拉取/合并模式拉回来（扩展还认得老路径）。

同步状态（上次同步时每个文件的指纹）存在扩展设置里，下次同步时拿来判断哪边变了。
同步进行时会弹出带进度条的提示框：准备清单时条块来回走，清单出来后按已处理/总数推进；
整包备份时进度条也是来回走（打包耗时不固定）。

## 整包备份按钮

点「整包备份到网盘」（魔法棒菜单里也有），调酒馆自带的整包备份接口：
服务端把所选分类打成一个 zip，扩展直接把 zip 传到网盘的 `data/<账号>/backups/` 目录。
默认包含设置、角色、聊天、世界书、预设、素材、扩展，**不含 secrets.json**；
勾选设置里的选项才会把 secrets.json（内含各渠道 API 密钥）也打进去。

恢复整包时，在酒馆设置里用自带的备份恢复功能，选网盘上下回来的 zip 导入即可。

## GitHub 仓库渠道（v1.1.0 新增）

逐文件同步到指定仓库的指定目录，和 WebDAV 渠道共用同一套三模式与清单逻辑，
两个渠道各记一份同步记录（`manifest` / `githubManifest`），互不干扰。

- **认证**：个人访问令牌（PAT）。GitHub → Settings → Developer settings →
  Personal access tokens，建 classic 令牌勾 `repo` 权限，或 fine-grained 令牌
  给该仓库 Contents 读写权限。令牌会跟着 settings.json 一起备份（恢复时本地有就用本地的、没有就用备份里的），不要发给任何人。  
- **实现**：走 Git Data API，不用 Contents API 逐个文件提交。一次同步只打一个
  commit：先 GET 递归 tree 拿到仓库现状（只传变了的文件），变了的文件逐个
  POST `/git/blobs`，再 POST `/git/trees`（以旧 tree 为底）、POST `/git/commits`、
  PATCH ref。空仓库（还没有任何 commit）时首次同步会自动建分支。
  变化判断拿 blob 的 sha 比对（tree 里没有时间戳）。
- **限制**：GitHub 单个仓库建议 1GB 以内。备份里背景图、角色图是大文件，
  仓库会慢慢变大；太大时可以在 GitHub 网页上删旧 commit 或换新仓库。
  API 限流 5000 次/小时（已登录），一次全量同步约几百次调用，够用。
- **整包备份目前只走 WebDAV**：GitHub 渠道只做逐文件同步。

## 实现

- `index.js`：WebDAV 客户端（MKCOL / PROPFIND / PUT / GET，Basic 认证）、
  GitHub 客户端（Git Data API：tree / blob / commit / ref，Bearer 令牌）、
  酒馆接口（角色、聊天、预设、设置、世界书、背景、头像、群组）、同步引擎。
- 酒馆接口都走同源 fetch，登录态 cookie 自动带上；POST 带 `X-CSRF-Token`
 （`script.js` 导出的 `getRequestHeaders()`）。聊天恢复走 `/api/chats/save`
 （带 `force: true`，直接覆盖同名聊天），不用 `/api/chats/import`（它永远新建，
  会建出副本）；角色恢复走 `/api/characters/import` 传 `preserved_name` 覆盖同名卡。
- 不用斜杠命令；也不改内置代码，luker 更新不丢。

## 注意

- 账号密码（WebDAV）与 PAT（GitHub）保存在酒馆 `extension_settings` 里，
  只发给你的 WebDAV 服务器 / GitHub API。
  同步 settings.json 时，WebDAV 密码字段会先去掉再上传（恢复时用本地的补回去）；
PAT 会跟着一起备份（恢复时本地有就用本地的、没有就用备份里的）。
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
