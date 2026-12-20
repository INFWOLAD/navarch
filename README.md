# Navarch 2.0.0

本机考勤导出与调度工具。使用 Node.js 24 内置模块，管理页面的静态资源随仓库提供，无需 npm 安装。

## 项目结构

- `index.js` 和 `lib/` 负责命令行导出、设备通信、文件生成、SFTP 上传和通知。
- `server.js` 启动本机面板。`portal/` 包含页面、连接配置与校验、考勤查询、任务调度及执行进程。`fallback.js` 也使用该目录中的调度逻辑。
- `users/` 存放名册，`template/` 存放导出格式。Git 只跟踪下表列出的公开模板。

## 首次运行

在项目根目录运行以下命令。`--version` 和 `--help` 在初始化之前也可用。

```sh
node setup.js
node index.js --version
node server.js
```

初始化会在各模板所在目录创建本地文件，已有文件会保留。若已存在自定义名册或导出格式，对应目录会跳过示例初始化。

| 仓库模板 | 本地文件 |
| --- | --- |
| `config.template.js` | `config.js` |
| `users/template.xlsx` | `users/roster.xlsx` |
| `template/template.json` | `template/attendance.json` |

可在相应目录中添加任意数量的 XLSX 名册和 JSON 导出格式，文件名无需包含人员类别或时间段。面板按文件列出选项，默认仅创建一条关闭的任务。查询会搜索所有实际名册，请移除重复人员。以 `template.xlsx` 或 `template.json` 命名的样板和旧版 `*.template.*` 样板不会列入选项。

管理页面默认自动打开 [本机面板](http://127.0.0.1:9527)，加 `--no-open` 可关闭自动打开。页面没有登录验证，仅在可信本机使用，请勿转发端口。

## 部署

1. 在 `config.js` 填写考勤机、输出目录、SFTP 和加签机器人配置。面板保存的 `config.local.json` 会按配置组覆盖默认值。两者都是明文文件，请限制读取权限。SFTP 默认端口 22，首次连接请核对主机指纹。仅在确需兼容旧网关时填写 `webhook.legacyTlsHost`，值为网关主机名。
2. 在 `users/` 替换名册。第一张表按姓名、工号、项目组、考勤 IC 卡排列，首行为表头。工号和卡号建议使用文本格式。仅当格式使用 `${attendanceCard}` 时才需要卡号。名册的第二张表按第一列姓名排除人员。
3. 在 `template/` 核对文件日期偏移、字段、分隔符和固定文本。示例使用 GBK 和 CRLF，含虚构固定文本，部署前按接收方规范修改。
4. 运行 `node index.js --check` 进行预校验。这会访问配置的服务，并在 SFTP 目录写入、检查和删除临时文件。

**请只编辑右列的本地文件，左列模板会提交到 Git。** 本地配置、名册、模板、日志、默认输出目录、主机信任记录和调度数据库已列入忽略规则。自定义输出路径也应放在仓库外或另行忽略。提交前检查实际暂存内容。

## 命令行导出

以下示例适用于 PowerShell 和 Bash。Windows cmd 请把文件名的单引号换成双引号。

```sh
node index.js --fileName 'attendance-${date}.txt' --oaMatch users/roster.xlsx --date -1 --fileTemplate attendance
```

`--oaMatch` 和 `--fileTemplate` 可自由搭配。`--check` 分别校验名册和模板，面板的名册校验会额外检查所选模板要求的字段。

`--date` 支持 0（当日）、-1（昨日）和 YYYYMMDD。文件日期默认等于考勤日期，可通过模板中的 `fileDateOffsetDays` 调整。文件名支持 `${date-1}` 和 `${date+1}`，不改变查询日期。

所有考勤机拉取成功后才生成文件。加 `--upload` 才上传并复核远端文件，空文件也可上传。上传失败会保留本地文件。`--silence` 屏蔽成功通知，失败通知仍受配置控制。

## 调度和测试

在面板核对时间、上传和兜底选项后开启计划。主调度依赖面板进程。可在 Windows 任务计划程序中每分钟运行一次 `node fallback.js`，起始目录为项目根目录。兜底从同一 SQLite 数据库读取计划与执行状态，无需重复指定模板和名册。

在独立的干净副本中运行 `node setup.js`，再运行 `node --test test/*.test.js`。测试会启动本机模拟服务，请保留示例设置。
