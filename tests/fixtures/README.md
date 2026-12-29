# DSH 测试资源

来源：DeepSeek Harness `dsh-v0.3.0-rc.2`，固定提交
[`3c8592f5417a5cb74e52832ac656260f3a3b58ee`](https://github.com/deepseek-ai/deepseek-harness/tree/3c8592f5417a5cb74e52832ac656260f3a3b58ee)。

- `dsh-theme/`：`packages/client/ui-theme/src/styles/` 的原始样式快照。
- `dsh/subprocess-types.ts`：`packages/subprocess/subprocess/src/types.ts` 的原始类型快照。
- `dsh/identity-types.ts`：从 `packages/workspace/workspace/src/types.ts` 和
  `packages/core/session/src/types.ts` 提取的身份类型。

以上资源采用 MIT 许可证，版权与许可见 [LICENSE](dsh-theme/LICENSE)。
它们仅用于测试，不进入插件安装包。

## 快照 SHA-256

| 文件 | SHA-256 |
| --- | --- |
| `dsh-theme/base.css` | `712f4c124dede72cb9a712d4fa07bae83f025165ffaf0d7dab228138014e872e` |
| `dsh-theme/corner-shape.css` | `6ce544c81c9744fbbb0403e211a394cb00e34de7a377d0b8fbcae4ec9914ddb4` |
| `dsh-theme/design-platform.css` | `72f39617fffb71702d63e8bf1d16ba11b985c24c9ad5f37a2c6a57d2b695bfa0` |
| `dsh/subprocess-types.ts` | `eaee04ce8bfaabdf616e86e1be9a98c3aeb3e675b18f43cfb670d762510a0535` |

## 本机目标宿主补充快照

`dsh-theme/gradient-shadow-text.css` 补充当前目标宿主的菜单模糊和 elevation 定义，
来自本机目标宿主提交 `4b399c39a6d1479cd84ca591b4d7c88e24d38a96` 的同名主题文件（该文件无本地修改）。其余快照仍保留上述固定版本。
文件 SHA-256：`b6e1e8387edbfa60ec03bb29aad7c01245c0adbd22229d5a6f2916caa7e7b427`。该文件仅用于离线测试，
不依赖运行时读取相邻仓库，不作为真实宿主已验收的证明。
