# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

主要用户是维护者本人和团队同事。他们日常以 DSH 为工作台，在其中驱动多个编码 Agent：Codex、Claude Code、Antigravity、Pi，以及基于 Codex / Claude Code 底座的自定义 Harness。他们需要在不离开当前 DSH 会话的情况下切换 Agent、组队分工、对比结论；有时通过 dsh-remote-control 在手机上操作。

当前为开发预览版，只在 macOS 上验证，暂不面向外部用户。首次上手引导和广泛兼容性不是现阶段目标。

## Product Purpose

在不修改 DSH 的前提下，把外部编码 Agent CLI 接入 DSH。每个外部 CLI 会话对应一个 DSH 原生会话；对话、工具活动、提问、历史、分支、恢复和额度都留在 DSH 原生界面里。

成功的标准是：用户在同一个原生会话里就能为任务选对 Agent、切换 Agent 和组建跨 Harness 团队，并且两侧状态始终一致，包括绑定关系、草稿、模型选择和原生会话对应关系。

## Positioning

- **原生 CLI 不被替换。** 认证、模型推理、工具、沙箱、hooks 和权限策略仍由各家 CLI 自己管理；插件只负责界面和会话层，不替代 CLI 本身的行为。
- **统一在 DSH 原生会话里。** 回复、工具、计划、审批、额度、分支和回滚都通过 DSH 原生会话界面呈现，不另做一套自绘聊天界面。
- **跨 Harness 协作。** 已开始的会话可以切换 Harness；开启智能体团队协作后，Lead 可派出任意 Harness 的可写、只读或独立 worktree 队友，共用任务板和消息。
- **手机远程可用。** 同一套会话和设置可以在 dsh-remote-control 的手机抽屉里使用。

## Operating Context

- **宿主与接入方式。** 插件运行在 DSH 宿主内，支持 Web Profile 和桌面版。外部 CLI 通过 Agent Client Protocol（ACP）接入：随包提供 `codex-acp`、`claude-agent-acp`、`pi-acp`，Antigravity 通过原生 `agy acp --stdio` 直连。
- **用户操作的位置。** 主要在输入栏选择 Harness、模型、推理强度和权限，另外还有这些界面：
  - 模型菜单中的智能体团队协作开关；
  - 侧边栏「Agent 运行」卡片；
  - 后台任务面板；
  - Harness 设置页（位于 DSH 设置中 Agent 预设之后）。
- **手机布局。** 宿主设置面板在 768px 以下变为全屏，分区导航改为横向。

## Capabilities and Constraints

- **硬性约束：不改宿主。** 禁止修改 DSH 宿主代码、构建产物，以及经 `node_modules` 或符号链接指向的宿主文件；功能与修复全部在本插件内实现（见 AGENTS.md）。
- **支持的宿主版本。** 支持的 DSH 版本及各版本的验证范围见 README.md 和 docs/implementation-status.md。
- **术语。**
  - **Harness：** Agent 后端，指 DSH 原生或某个外部 CLI。
  - **自定义 Harness：** 只能在 YAML 中配置，基于 Codex 或 Claude Code 底座。
  - **内置 Harness：** 可以改名或隐藏。
  - **团队协作：** Lead 会话派出队友分工；队友可以是 DSH 原生或外部 Harness，外部队友可设为只读或在独立 worktree 中修改。早期的委派与讨论已被它取代。
- **设置的生效方式。** 设置立即保存到当前 Profile 的配置文件。部分设置要等下次启动原生进程才生效，界面会标出。

## Brand Commitments

- **跟随宿主外观。** 插件没有自己的视觉品牌。颜色、材质、圆角只取宿主的 `--dsw-*` 变量，跟随宿主深浅主题，不自带品牌色。
- **Harness 颜色。** 各 Harness 的识别色就是现有的圆点颜色（DSH、Codex、Claude Code、Antigravity、Pi），只用于识别，不做装饰；自定义 Harness 沿用其底座的颜色。
- **语言。** 中文是主界面语言。英文文案键必须与中文同步（`zh` 与 `en` 共用一套键），但英文措辞不要求同等打磨。

## Evidence on Hand

- **已有材料。**
  - 截图：docs/codex-web.png、docs/claude-web.png。
  - 实现状态：docs/implementation-status.md。
  - 委派命令设计稿：delegation-command-design.html（历史材料，委派已于 2026-12-07 移除）。
- **设置页重设计画布（2026-12-05）。** https://claude.ai/artifact/1NwaPWVWizL8xQWZDPQ6ZP
- **没有的东西。** 没有用户评价、外部用户数据、性能基准或公开发布材料，不得编造。

## Product Principles

1. **原生优先。** 优先使用宿主原生组件、插槽和行为，而不是自绘替代品；宿主已有惯例时照着做。
2. **Agent 的事由 CLI 决定。** 不重新实现、也不覆盖底层 CLI 的决定（认证、权限、工具等），只如实呈现。
3. **两侧状态一致。** 切换、分支、回滚和恢复都不能丢失绑定关系、草稿或原生上下文。
4. **手机是一等场景。** 每个设置页和面板都要在约 390px 宽的触屏上可用：点击区域 44px、输入框 16px 字号避免 iOS 自动缩放、没有横向溢出。
5. **在发生的地方说明何时生效。** 副作用在出现的位置直接标出，例如「下次启动生效」或只读提示，不藏在页面开头的介绍里。

## Accessibility & Inclusion

- **标准。** 目标是 WCAG 2.1 AA：对比度、完整的键盘操作和可见焦点，以及控件、菜单、开关的读屏标签。
- **触屏与动效。** `pointer:coarse` 下点击区域不小于 44px；所有动效都遵守 `prefers-reduced-motion`。
