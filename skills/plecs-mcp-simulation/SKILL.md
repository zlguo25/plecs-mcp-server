---
name: "plecs-mcp-simulation"
description: "PLECS MCP 仿真：无需解析.plecs文件，加载模型/发现outport/覆盖参数/plecs_rms算RMS/读输出值"
---

# PLECS MCP 仿真技能

## 目的

通过 MCP plecs 工具链（工具名前缀 `plecs_*`），**不手动解析 `.plecs` 源文件**（不 grep Component/Name/Connection 结构），即可完成：模型加载 → 输出端口(outport)发现 → 参数覆盖 → 仿真 → RMS/输出值读取。

## 前置条件

- PLECS 已运行，RPC 接口开启：`File → Preferences → General → RPC interface`（勾选，端口 1080）
- MCP plecs 已注册，工具可用
- 模型可被 PLECS 正常打开

## 标准工作流

### 1. 确认连接与已打开模型

调用 `plecs_status` —— 返回 PLECS 版本 + 已打开模型列表。任何操作前先跑一次。

### 2. 加载模型

`plecs_load`，`path` 用绝对路径（Windows 正斜杠/反斜杠均可，如 `E:/path/model.plecs`）。

### 3. 发现 outport（核心，替代解析源文件）

- `plecs_get_model_tree` 返回组件层级。
- 顶层模型的输出端口 = **类型为 `Output` 的组件**（Signal Outport），其 **`Index` 值决定输出通道顺序**：Index 1 → 仿真结果 channel "0"，Index N → channel "N-1"。
- ⚠️ 大模型 `getModelTree` 返回可能被截断。此时改用 `plecs_get` 逐级查询，或直接用 XML-RPC 直连（见"读取 max/min"章节的脚本），不要 grep 源文件。

### 4. 读取参数

`plecs_get`：
- `path` = 模型名、`param` 留空 → 返回全部模型级参数，重点是：
  - `InitializationCommands`：初始化命令，含**派生变量逻辑**（如 `Vac_amp = Vac*sqrt(2)`）
  - `TimeSpan`：默认仿真时长
- 组件参数：`path` = `"模型名/组件名"`，如 `"Model/L1"`，`param` = 参数名。

### 5. 覆盖参数（多工况对比，不改源文件）

两种方式，均不写盘：
- `plecs_simulate` / `plecs_rms` 的 `opts.ModelVars`（推荐）
- `plecs_set`（内存修改）

⚠️ **派生变量陷阱**：初始化命令里如 `Vac = 230; Vac_amp = Vac*sqrt(2);`，在 `ModelVars` 里设 `Vac` **不会**重算 `Vac_amp`（实测结果不变）。必须直接设最终量 `Vac_amp`（或两者都设）。设置前务必先读 `InitializationCommands` 确认变量依赖关系。

### 6. 仿真 + RMS

用 `plecs_rms`（**RMS 必须用它，采用统一重采样**）：
- `model`：打开的模型名
- `opts`：`{"ModelVars": {...}, "TimeSpan": 0.13}`（TimeSpan ≥ 窗口末端）
- `window`：`[tStart, tEnd]`
- `fsw`：开关频率；工具用 `fs = 20×fsw` 重采样（默认 fs_mult=20）

返回每通道 `{rms, mean, points}`；通道键 `"0".."N-1"` 对应 outport Index 1..N。

### 7. 读取 max/min（plecs_rms 不返回这两项）

`plecs_rms` 只返回 rms + mean。需要 max/min 时：
- `plecs_simulate`（`OutputFormat: "Plain"`）返回 `{Time, Values}`，在窗口内对每个 `Values[ch]` 取 `max()/min()`。
- ⚠️ 大模型返回会被 MCP 层截断。此时用 **XML-RPC 直连**（见下方脚本），调用 `plecs.simulate` 后本地计算。

## 工具速查

| 工具 | 用途 |
|------|------|
| plecs_status | 连接检查 + 已打开模型 |
| plecs_load / plecs_close | 加载/关闭模型 |
| plecs_get / plecs_set | 读/写参数（set 不写盘） |
| plecs_get_model_tree | 组件层级 / 发现 outport |
| plecs_simulate | 时域仿真（原始波形） |
| plecs_rms | 重采样 RMS + mean（推荐算 RMS） |
| plecs_analyze | 频域/稳态分析 |
| plecs_scope | Scope 块控制 |
| plecs_codegen | 代码生成 |
| plecs_list_methods / plecs_method_help | 方法发现/帮助 |

## 常见坑

1. **ModelVars 派生变量不生效**：设 `Vac` 不会重算 `Vac_amp = Vac*sqrt(2)`，要直接设 `Vac_amp`。
2. **plecs_rms 只给 rms/mean，无 max/min**：max/min 需原始波形。
3. **大返回被截断**：`getModelTree`/`simulate` 结果过大时，改用 XML-RPC 直连（Python `xmlrpc.client` 或 node `@foxglove/xmlrpc`）到 `http://localhost:1080/RPC2`。
4. **通道顺序 = outport Index 顺序**：channel "0" 对应 Index 1。
5. **1:1 变压器两侧电流相同属正常**（如 Tpri/Tsec 同值），非 bug。

## 关键红线

- **永不修改 `.plecs` 源文件**：用 `ModelVars` / `plecs_set`（内存）覆盖参数。
- **RMS 必须用 `plecs_rms`**（统一重采样 20×fsw），不要从变步长数据自己算 RMS——两者结果会有小幅差异，以 `plecs_rms` 为准。
- max/min 用原始变步长波形极值（重采样会平滑尖峰，使极值偏小）。

## 读取 max/min 的脚本模板

见 `scripts/read_outputs.py`：XML-RPC 直连，避免截断，支持 `--var K=V` 覆盖参数，计算窗口内 RMS/max/min。
