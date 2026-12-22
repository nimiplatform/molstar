# Mol* 3D 分子结构工作台

面向 Nimi 桌面端与 Hosted Web 适配的 Mol* 3D 分子结构工作台。你可以在 GPU 加速的 WebGL 视口中实时探索蛋白质、核酸、冷冻电镜复合物、小分子配体与 AlphaFold 预测结构，并结合实时读取结构元数据的 Nimi AI 结构生物学导师与 Nimi PC 分子笔记书签存档开展研究与学习。

## 快速上手

1. 打开应用即可直接进入实时 Mol* 3D 分子视图——无需登录或外网即可加载内置离线示例结构（**1CRN Crambin**、**1CBS CRABP-II + 视黄酸配体**、**AF-P04637 人源 p53**、**1BNA B-DNA 双螺旋**），拖入本地 `.pdb`、`.cif`、`.bcif`、`.mol2`、`.sdf` 文件，切换飘带/表面/球棍等渲染样式、测量原子间距、查看序列、保存可复现状态快照并导出高清截图。
2. 通过 Mol* 左侧 **Home / Sample Structures（Offline）** 或 **Download Structure** 面板、拖拽本地分子文件到画布，或点击 **Nimi 工作台**抽屉中的内置离线示例即可加载分子。
3. 点击右下角 **AI Tutor** 打开可折叠 **Nimi AI 结构生物学导师**抽屉。它会自动读取当前加载分子的实时元数据（PDB / AlphaFold 编号、标题、实验方法与分辨率、聚合物链、非聚合物配体及当前选中的残基），支持流式生成 **解析当前结构（Explain Structure）**、**配体与活性位点分析（Ligand Interactions）**、**学习指南（Study Guide）**、**突变假设（Mutation Hypotheses）** 及自由化学/生物学问答，并可一键导出为 Markdown。
4. 切换到抽屉中的 **Saved Notes** 标签页，可将当前结构书签与分子学习笔记显式保存到你的 Nimi PC，并在不同会话中随时重新打开或一键重载 PDB / AlphaFold 书签结构。

## 模型配置

所有 AI 模型路由与凭据均由你 Nimi PC 上的 Nimi Center 统一管理，本应用不会索取或保存任何第三方 API Key：

- **AI 结构生物学与化学导师（`scientist`，AI 功能必选）：** 基于当前 3D 结构的实时链、配体与选中残基元数据，通过流式文本生成提供结构解析、配体相互作用分析、学习指南、突变假设与化学问答。

## 数据处理与存储

- **访客预览模式（未连接 Nimi）：** 3D 渲染、本地分子文件解析（`.pdb`/`.cif`/`.bcif`/`.mol2`/`.sdf`）、测量、截图与访客草稿笔记仅保留在当前浏览器本地（`localStorage`），绝不会在未经操作时上传至 Nimi PC。
- **Nimi PC 分子笔记与书签（连接后）：** 点击保存会将结构书签与学习笔记写入 Nimi PC Runtime 托管 JSON 存储（`molstar/v1/notes.json`），仅在存储确认写入成功后提示已保存。
- **本地草稿隔离：** 浏览器本地笔记与书签绝不会静默合并到已连接账号的 Nimi PC 存储中，也不会弹出强制导入横幅；你可以随时在 Saved Notes 面板中按需点击 **Save to Nimi PC** 或 **Load from Nimi PC**。
- **短暂断连与显式退出：** 短暂断连仅会中止在途的 AI 流式输出，不会清空当前 3D 分子视图或正在编辑的学习笔记；显式退出登录、撤权或切换账号时会立即中止在途 AI 流并清空上一会话的导师输出与已认证的 Nimi PC 笔记内存缓存。

## 已知限制

- **需要 WebGL：** GPU 加速的 3D 大分子渲染依赖支持 WebGL 的浏览器或桌面端运行环境。
- **公共数据库直接拉取：** 按 PDB、PDBe、EMDB 或 AlphaFold 编号加载结构时会直接请求公共结构生物学数据库；本地拖拽的分子文件完全在浏览器内存中本地解析。
- **本地坐标文件不上传至 Nimi PC：** 书签保存 PDB / AlphaFold 编号、结构元数据摘要与 Markdown 学习笔记（遵循 Nimi 单文档 256 KiB JSON 限制）；重新查看未公开的本地坐标文件笔记时请重新拖入该文件。
- **桌面端与网页端存储分区独立：** Desktop（`managed-web`）与 Hosted Web（`web`）在 Nimi Runtime 中拥有独立存储分区，可使用 Markdown 导出功能跨端备份学习笔记。
- **断线状态透明：** 与 Nimi PC 断开连接时，AI 导师与 Nimi PC 笔记保存会明确提示未连接状态，绝不会误报已保存；本地 3D 查看与文件加载始终可用。

## 帮助与源码

- Nimi 适配仓库：https://github.com/nimiplatform/molstar
- 问题反馈与支持：https://github.com/nimiplatform/molstar/issues
- 上游项目（MIT）：https://github.com/molstar/molstar
