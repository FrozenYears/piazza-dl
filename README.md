# piazza-dl

一个零依赖的油猴（Tampermonkey）脚本，在 Piazza 课程的 `Resources` 页面增加批量勾选、展开分页、关键词快选、保存到本地目录、触发浏览器/IDM 下载和直链导出功能。

已按 Piazza 现版 React 页面（`div.resource-section`、`#resourceLink_idx*`、`button#seeAllResources_*`）适配，并保留对经典表格布局的兼容。在 CS 101、SI140A.02、CS 100_2026、SI 120、SI 100B 五门课上确认过结构。

## 安装

1. 在 Edge 或 Chrome 安装 [Tampermonkey](https://www.tampermonkey.net/)。
2. 点 [一键安装 piazza-dl.user.js](https://raw.githubusercontent.com/FrozenYears/piazza-dl/main/piazza-dl.user.js) 让 Tampermonkey 自动弹出安装页；也可以打开 [piazza-dl.user.js](./piazza-dl.user.js) 复制全文，在 Tampermonkey 管理面板新建脚本粘贴保存（`Ctrl + S`）。
3. 打开任意课程的 `Resources` 页（`https://piazza.com/.../resources`），页面右下角会出现工具栏，每个文件左侧会出现复选框。

## 选择文件

- 点复选框可单独勾选，按住 `Shift` 再点另一行可以连选中间一段。
- 有文件的分组标题右侧带有一个「全选」复选框，空分组（比如还没有内容的 `Exam`）不会显示。
- 遇到超过 10 条被 Piazza 折叠分页的分组（如 SI140A.02 的 `Homework`、`Lecture Notes`），工具栏会自动出现 `展开分页 (N)`，点一下就能把当前课程所有分页一次展开。
- 点右上角的设置图标可以按关键词或后缀批量勾选，比如输入 `pdf, zip, quiz`（逗号或空格分隔）再点「勾选匹配」。

## 下载方式

### 保存到目录

点「保存到目录」后选一个本地文件夹，脚本会通过 File System Access API 和 `GM_xmlhttpRequest` 带 Cookie 直接写文件到该目录，不走浏览器默认下载队列。默认开启「按分组建子目录」和「跳过已有同名文件」，都可以在设置菜单里关掉。

部分课程的讲义标题没有后缀（如 `Lecture_12.2-Binary_Search_Trees_Lecture_fixed` 或 `Graph 7 Cut space and flow space`），脚本会保留可读标题，再从 `Content-Disposition`、跳转后的 URL 或 `Content-Type` 补上真实扩展名；不会把 `.2` 这样的章节小数点当成扩展名。如果服务器返回的是 `text/html` 登录页，会直接记为失败并给出「重试」按钮，不会把网页存成假 PDF。

### 触发下载

点「触发下载」会按设定间隔（默认 `600ms`）用浏览器原链接逐个发起下载，方便 IDM 浏览器扩展自动接管并沿用当前登录态。也可以在设置菜单里把触发方式切到「油猴托管下载」，间隔可在 `300ms`、`600ms`、`1s`、`1.5s` 之间选。

### 复制直链和导出 .txt

点「复制直链」（或设置菜单里的「导出直链 (.txt)」），脚本会用带 `Range: bytes=0-0` 的 `GET` 请求追踪 302 跳转并在拿到响应头后立刻中断，避免下载完整文件，拿到 S3 或 CloudFront 预签名地址后直接放进剪贴板或导出文本文件。在 IDM 里点「任务 -> 从剪贴板添加批量下载」或「导入 -> 从文本文件」即可。

## 使用说明与常见问题

- 第一次使用「保存到目录」或「复制直链」时，Tampermonkey 会弹出 `@connect` 跨域授权框，点「总是允许」即可。
- 用浏览器原链接方式连续触发下载时，如果 Edge 提示「允许下载多个文件」，点允许。
- 若切换到「油猴托管下载」时报错，可以把 Tampermonkey 设置模式调到「高级」，把「下载模式」改为 `Browser API`。
- Firefox 和 Safari 不支持 `showDirectoryPicker`，「保存到目录」不可用，可以改用「触发下载」或「复制直链」。
- 工具栏会自动跟着页面背景切换浅色和深色主题（兼容 Dark Reader）。切换到 `Course Information` 或 `Staff` 标签页时会自动隐藏，切回 `Resources` 时恢复。
