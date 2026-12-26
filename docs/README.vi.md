<div align="center">

# hmoc-steward-acp

**Chạy Devin, Antigravity và Cursor / Grok Build — cùng hai adapter tương thích bật theo yêu cầu là Claude Agent ACP và GitHub Copilot — như các provider hạng nhất trong OpenCode V2.**

<p><a href="../README.md">English</a> · <strong>Tiếng Việt</strong></p>
<p><a href="https://www.npmjs.com/package/hmoc-steward-acp"><img src="https://img.shields.io/npm/v/hmoc-steward-acp?style=for-the-badge&logo=npm&logoColor=white&color=CB3837" alt="Phiên bản npm trực tiếp" /></a> <a href="../LICENSE"><img src="https://img.shields.io/badge/license-MIT-2563EB?style=for-the-badge" alt="Giấy phép MIT" /></a> <a href="https://opencode.ai"><img src="https://img.shields.io/badge/OpenCode_V2-%3E%3D2.1.4_%3C3-111827?style=for-the-badge" alt="Tương thích OpenCode V2" /></a> <a href="https://www.youtube.com/@Elecosys"><img src="https://img.shields.io/badge/YouTube-%40Elecosys-FF0000?style=for-the-badge&logo=youtube&logoColor=white" alt="Kênh YouTube @Elecosys" /></a> <a href="https://ko-fi.com/shynlee04"><img src="https://img.shields.io/badge/Ko--fi-Support-FF5E5B?style=for-the-badge&logo=ko-fi&logoColor=white" alt="Ủng hộ qua Ko-fi" /></a> <a href="https://buymeacoffee.com/shynlee04l"><img src="https://img.shields.io/badge/Buy_Me_a_Coffee-Donate-FFDD00?style=for-the-badge&logo=buy-me-a-coffee&logoColor=black" alt="Ủng hộ qua Buy Me a Coffee" /></a></p>
</div>

> [!NOTE]
> English is canonical ([README.md](../README.md)). Bản tiếng Anh là bản chuẩn; hướng dẫn tiếng Việt này luôn được đồng bộ với nhánh chính trên GitHub.

`hmoc-steward-acp` biến các agent hỗ trợ ACP — mặc định gồm **Devin**, **Antigravity** và **Cursor / Grok Build**, cùng hai adapter tương thích bật theo yêu cầu là **Claude Agent ACP** và **GitHub Copilot** — thành các provider gốc trong OpenCode V2 trên macOS, Linux, WSL và Windows. Bạn chọn model của từng Harness trực tiếp trong OpenCode, cho phép phiên ACP ngoại lai gọi các công cụ host hợp lệ của OpenCode, hoặc giao việc cho các phiên con trong khi OpenCode quản lý toàn bộ lịch sử hội thoại, diff, kết quả công cụ và thẻ duyệt quyền theo dự án tại một nơi.

## Cài đặt nhanh

Mặc định không cần cấu hình (không bắt buộc wizard cài đặt, không tự đăng nhập hay gửi prompt thử) — thêm `--configure` bất cứ lúc nào để mở trình cấu hình tương tác có hướng dẫn. Chọn **một** cách cài và **một** phạm vi (toàn cục hoặc dự án):

### 1. Dán 1 lần cho trợ lý lập trình AI *(nhanh nhất cho vibecoder)*

Dán 3 dòng sau vào OpenCode, Claude Code, Cursor, Antigravity hoặc Codex — trợ lý của bạn sẽ chẩn đoán chỉ đọc, cài đặt không tương tác (không bao giờ truyền `--configure` trong shell non-TTY) và xác minh an toàn ([hướng dẫn trợ lý AI đầy đủ](./agent-install.vi.md) · [SKILL.md](../skills/hmoc-steward-acp-onboarding/SKILL.md)):

```text
Cài đặt và kiểm tra hmoc-steward-acp cho OpenCode V2 theo https://github.com/shynlee04/hmoc-steward-acp/blob/main/skills/hmoc-steward-acp-onboarding/SKILL.md (xem thêm https://github.com/shynlee04/hmoc-steward-acp/blob/main/docs/agent-install.vi.md).
Chẩn đoán chỉ đọc trước, cài đúng một phạm vi không tương tác (toàn cục hoặc dự án này — không truyền --configure trong shell non-TTY), và dừng lại không sửa opencode.json nếu có lỗi.
Sau khi xong, nhắc tôi chạy `opencode reload` và liệt kê các Harness đã sẵn sàng cùng các adapter `[OFF · compat]` tôi có thể bật trong `/acp-harnesses`.
```

### 2. Cài 1 dòng qua npm *(nhanh nhất, không cần Bun)*

Ổn định và được đồng bộ với bản phát hành GitHub qua quy trình release (chỉ cần `Node.js >= 20`). Kiểm tra phiên bản npm trực tiếp bằng `npm view hmoc-steward-acp version`, rồi cài toàn cục bằng **một** lệnh (cài riêng cho một dự án nằm trong mục mở rộng bên dưới):

```bash
npm view hmoc-steward-acp version      # xác nhận phiên bản npm đang phát hành
opencode plugin add hmoc-steward-acp   # cài toàn cục 1 dòng trong OpenCode
# hoặc qua npx (mặc định không cần cấu hình, hoặc cấu hình tương tác có hướng dẫn):
npx hmoc-steward-acp
npx hmoc-steward-acp --configure
```

### 3. Cài tự động 1 lệnh đa hệ điều hành từ nhánh `main` GitHub

Yêu cầu `git`, `Bun >= 1.3.0` và `Node.js >= 20` — chưa cài Bun? Dùng cách cài 1 dòng qua npm ở trên. Thêm `-s -- --configure` (macOS/Linux/WSL) hoặc `$env:HMOC_CONFIGURE=1` (Windows PowerShell) để mở trình cấu hình tương tác ngay sau khi build.

**macOS / Linux / WSL (toàn cục):**

```bash
curl -fsSL https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.sh | bash
# hoặc kèm trình cấu hình tương tác có hướng dẫn (chỉ TTY):
curl -fsSL https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.sh | bash -s -- --configure
```

**Windows PowerShell (toàn cục):**

```powershell
irm https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.ps1 | iex
# hoặc kèm trình cấu hình tương tác có hướng dẫn (chỉ TTY):
try { $env:HMOC_CONFIGURE=1; irm https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.ps1 | iex } finally { Remove-Item Env:HMOC_CONFIGURE -ErrorAction SilentlyContinue }
```

> **Chỉ mới cài Claude Agent ACP hoặc GitHub Copilot?** Truyền `--force` để vẫn ghi cấu hình OpenCode (ví dụ `npx hmoc-steward-acp --force`, `bash -s -- --force`, hoặc trên Windows PowerShell `try { $env:HMOC_FORCE=1; irm https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.ps1 | iex } finally { Remove-Item Env:HMOC_FORCE -ErrorAction SilentlyContinue }`), sau đó bật mục `[OFF · compat]` trong `/acp-harnesses` (hoặc bật trực tiếp trong `--configure`).

### Lượt chạy đầu tiên trong 30 giây

1. **Nạp lại OpenCode:** Chạy `opencode reload` (hoặc **Reload configuration** trên Desktop).
2. **Đăng nhập và chọn model:** Mở `/connect` nếu bạn chưa đăng nhập CLI nhà cung cấp, rồi mở `/models` và chọn `devin/<model>`, `antigravity/<model>` hoặc `cursor/<model>` (hoặc bật `claude-acp` / `github-copilot-acp` trước).
3. **Quản lý trực tiếp bất cứ lúc nào:** Chạy `/acp-harnesses` trong TUI, hoặc mở **Settings** > **ACP Harnesses** trong Desktop GUI (yêu cầu OpenCode `>= 2.6.0`).

<details>
<summary><strong>Cài đặt riêng theo dự án (1 lệnh GitHub và npm)</strong></summary>

Chỉ chọn **một** phạm vi loại trừ lẫn nhau (toàn cục hoặc dự án — không chạy cả hai trừ khi bạn muốn ghi cả hai tệp). Phạm vi dự án ghi vào tệp cấu hình dự án đã phân giải (`opencode.json`, hoặc `.opencode/opencode.jsonc` / `.opencode/opencode.json` sẵn có):

- **macOS / Linux / WSL — phạm vi dự án (cài tự động GitHub):**
  ```bash
  curl -fsSL https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.sh | bash -s -- --project /path/to/repo
  ```
- **Windows PowerShell — phạm vi dự án (an toàn cho phiên shell, tự dọn `HMOC_PROJECT_DIR`):**
  ```powershell
  try { $env:HMOC_PROJECT_DIR="C:\path\to\repo"; irm https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.ps1 | iex } finally { Remove-Item Env:HMOC_PROJECT_DIR -ErrorAction SilentlyContinue }
  ```
- **Phạm vi dự án qua npm** (giữ nguyên `--project` trên mọi lệnh; xác minh `npm view hmoc-steward-acp version` trước):
  ```bash
  npx hmoc-steward-acp --check --project /path/to/repo
  npx hmoc-steward-acp --diagnostics --project /path/to/repo
  npx hmoc-steward-acp --project /path/to/repo
  ```
- **Kiểm tra chỉ đọc toàn cục qua npm:**
  ```bash
  npx hmoc-steward-acp --check
  npx hmoc-steward-acp --diagnostics
  ```

</details>

<details>
<summary><strong>Clone, build thủ công và chẩn đoán chỉ đọc (<code>--check</code> / <code>--diagnostics</code>)</strong></summary>

Quy trình an toàn của script cài nhanh ([install.sh](https://github.com/shynlee04/hmoc-steward-acp/blob/main/scripts/install.sh) / [install.ps1](https://github.com/shynlee04/hmoc-steward-acp/blob/main/scripts/install.ps1)): clone hoặc cập nhật nhánh `main` (shallow) vào `~/.local/share/hmoc-steward-acp` (`$env:LOCALAPPDATA\hmoc-steward-acp` trên Windows), cài dependency cố định (`bun install --frozen-lockfile`), build `dist/tui.js`, dừng lại mà không chạm vào `opencode.json` đang chạy nếu có lỗi hoặc thư mục đang bẩn, rồi ghi cấu hình OpenCode gọn gàng đồng thời giữ nguyên plugin sẵn có, chú thích JSONC và bộ chọn tắt plugin.

Muốn tự chạy và kiểm tra từng bước? Clone nhánh chính và build `dist/tui.js` (yêu cầu `git`, `Bun >= 1.3.0` và `Node.js >= 20`):

```bash
git clone --depth 1 https://github.com/shynlee04/hmoc-steward-acp.git ~/.local/share/hmoc-steward-acp
cd ~/.local/share/hmoc-steward-acp
bun install --frozen-lockfile
bun scripts/build-npm.ts
```

Sau đó ghi **một** phạm vi từ thư mục đã clone (trên Windows PowerShell, clone vào `$env:LOCALAPPDATA\hmoc-steward-acp` và thay `"$(pwd)"` bằng `(Get-Location).Path`):

- **Phạm vi toàn cục:**
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)"
  ```
  Ghi trì hoãn đã xác nhận khi không có Harness hoạt động nào được phân giải (chỉ phạm vi toàn cục):
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --force
  ```
- **Phạm vi dự án** (giữ nguyên `--project` trên mọi lệnh theo dự án):
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --project /path/to/repo
  ```
  Ghi trì hoãn đã xác nhận khi không có Harness hoạt động nào được phân giải (giữ nguyên `--project`):
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --project /path/to/repo --force
  ```

**Đã có bản checkout cục bộ? Chẩn đoán chỉ đọc trước (không build, không ghi tệp):**

- Phạm vi toàn cục:
  ```bash
  node bin/hmoc-steward-acp.mjs --check        # OpenCode V2, Harness và tệp cấu hình đích toàn cục
  node bin/hmoc-steward-acp.mjs --diagnostics  # báo cáo chẩn đoán đã ẩn bí mật (thêm --json cho JSON)
  ```
- Phạm vi dự án (giữ nguyên `--project` trên mọi lệnh):
  ```bash
  node bin/hmoc-steward-acp.mjs --check --project /path/to/repo        # OpenCode V2, Harness và tệp cấu hình dự án
  node bin/hmoc-steward-acp.mjs --diagnostics --project /path/to/repo  # báo cáo chẩn đoán cho phạm vi dự án đó
  ```

`--check` in ra đường dẫn tệp cấu hình đích đã phân giải và các tệp thực thi tìm thấy; riêng `--check` không chứng minh sự tồn tại của `dist/tui.js` hay trạng thái đăng nhập nhà cung cấp.

</details>

<details>
<summary><strong>Quy tắc môi trường runtime (WSL, khôi phục ngoại tuyến, bộ chọn tắt và lưu ý <code>github:...</code>)</strong></summary>

- **Môi trường WSL / máy chủ OpenCode:** Luôn chẩn đoán và cấu hình bên trong đúng môi trường runtime của máy chủ OpenCode (ví dụ trong WSL khớp với checkout và `PATH` của máy chủ; không trộn `PATH` Windows với máy chủ OpenCode chạy trong WSL).
- **Khôi phục khi ngoại tuyến hoặc build dở dang:** Nếu `git clone`, `bun install --frozen-lockfile` hoặc `bun scripts/build-npm.ts` lỗi — hoặc thiếu `dist/tui.js` — hãy dừng lại mà không sửa bất kỳ đăng ký `opencode.json` đang hoạt động nào.
- **Giữ nguyên bộ chọn tắt plugin:** Không xóa các bộ chọn tắt sẵn có (`"-hmoc-steward-acp"` hoặc `"-hivemind-steward-oc-devin"`) trừ khi bạn chủ định bật lại plugin.
- **Vì sao không dùng `opencode plugin add github:...` hay `npx github:...`?** Trình cài đặt plugin tích hợp của OpenCode hiện lỗi ở bước chuẩn bị build cho dependency git (`git-dependency`), còn npm 12 chặn mặc định đường dẫn git (`allow-git=none`). Hãy dùng cách cài 1 dòng qua npm, lệnh cài nhanh từ GitHub hoặc quy trình clone-và-build ở trên.

</details>

## Cấu hình dễ dàng và toàn bộ tùy chọn

Cấu hình mặc định không cần chỉnh sửa đã chạy ngay sau khi cài. Khi cần tùy biến đường dẫn binary, cô lập subagent, bật/tắt adapter tương thích (`optIn`) hoặc chính sách lưu deny, bạn có thể chọn một trong ba cách sau.

### Cách A — Trình cấu hình CLI có hướng dẫn (terminal tương tác)

Chạy `--configure` trong terminal tương tác để chọn sẵn preset hoặc đi qua từng tùy chọn (thêm `--configure --reset` để xóa các ghi đè `optIn` và đường dẫn binary đã lưu hoặc khôi phục khi tùy chọn xung đột). Công cụ hiển thị bản xem trước thay đổi trước khi ghi, giữ nguyên chú thích JSONC và bộ chọn tắt plugin (`"-hmoc-steward-acp"` / `"-hivemind-steward-oc-devin"`), không ghi thông tin xác thực và tự đóng an toàn trong môi trường non-TTY/CI để script không bị treo.

- **Từ bản cài GitHub — phạm vi toàn cục (macOS / Linux / WSL):**
  ```bash
  node ~/.local/share/hmoc-steward-acp/bin/hmoc-steward-acp.mjs --spec ~/.local/share/hmoc-steward-acp --configure
  ```
- **Từ bản cài GitHub — phạm vi dự án (macOS / Linux / WSL):**
  ```bash
  node ~/.local/share/hmoc-steward-acp/bin/hmoc-steward-acp.mjs --spec ~/.local/share/hmoc-steward-acp --project /path/to/repo --configure
  ```
- **Từ bản cài GitHub — phạm vi toàn cục (Windows PowerShell):**
  ```powershell
  node "$env:LOCALAPPDATA\hmoc-steward-acp\bin\hmoc-steward-acp.mjs" --spec "$env:LOCALAPPDATA\hmoc-steward-acp" --configure
  ```
- **Từ bản cài GitHub — phạm vi dự án (Windows PowerShell):**
  ```powershell
  node "$env:LOCALAPPDATA\hmoc-steward-acp\bin\hmoc-steward-acp.mjs" --spec "$env:LOCALAPPDATA\hmoc-steward-acp" --project "C:\path\to\repo" --configure
  ```
- **Từ bản cài npm đã xác minh — phạm vi toàn cục:**
  ```bash
  npx hmoc-steward-acp --configure
  ```
- **Từ bản cài npm đã xác minh — phạm vi dự án:**
  ```bash
  npx hmoc-steward-acp --project /path/to/repo --configure
  ```

### Cách B — Giao diện trực tiếp trong OpenCode (không cần sửa JSON)

- **OpenCode TUI:** Chạy `/acp-harnesses` (alias `/harnesses` và `/acp`, lệnh `steward.acp.harnesses`).
- **OpenCode Desktop GUI:** Mở **Settings** > **ACP Harnesses** (yêu cầu OpenCode `>= 2.6.0`; server và TUI hỗ trợ OpenCode V2 `>=2.1.4 <3`).

Kiểm tra sức khỏe, đường dẫn ghi đè, chế độ cầu nối, công tắc bật/tắt adapter tương thích `[OFF · compat]`, deny đã lưu, tài khoản và biến môi trường theo Harness ngay trong OpenCode. Chỉnh sửa mới trên giao diện `/acp-harnesses` hoặc Desktop Settings giữ hiệu lực theo từng trường cho đến khi tùy chọn khai báo tương ứng trong `opencode.json(c)` thay đổi; khi tùy chọn khai báo đó thay đổi, giá trị khai báo mới tự động chiếm ưu tiên. Quy tắc ưu tiên theo từng trường này áp dụng cho `harnesses.<id>.bin`, `harnesses.<id>.bridge` và `harnesses.<id>.optIn` của adapter tương thích (`true | false`, chỉ cho các adapter tương thích).

### Cách C — Mẫu `opencode.json` chép-dán nhanh

Khi cấu hình thủ công hoặc lưu cấu hình vào repo dự án, đặt một mẫu vào `opencode.json` (hoặc `.opencode/opencode.jsonc` / `.opencode/opencode.json` sẵn có), thay thế mục `hmoc-steward-acp` cũ thay vì thêm bản trùng.

**1. Mặc định không cần cấu hình** — đăng ký mặc định Devin, Antigravity và Cursor / Grok Build (giữ Claude Agent ACP và GitHub Copilot tắt ở trạng thái `[OFF · compat]` trừ khi bạn bật chủ động hoặc đã có cấu hình/thông tin xác thực sẵn), bật cầu nối `subagent` xuyên provider (`true`) và `granularDenyPolicy: "explicit-only"`:

```jsonc
{
  "plugins": [
    // Dùng đường dẫn tuyệt đối tới bản checkout đã build (ví dụ "/path/to/hmoc-steward-acp") khi cài từ GitHub,
    // hoặc "hmoc-steward-acp" sau khi xác minh phiên bản npm trực tiếp.
    "hmoc-steward-acp"
  ]
}
```

**2. Cô lập nghiêm ngặt cùng provider** — chỉ cho phép mỗi Harness gọi `"self"`, các provider gốc của OpenCode và agent cùng provider trong khi từ chối các Harness ACP ngoại lai khác (`"same-provider-auto"` chỉ bật cầu nối cùng provider khi có công cụ host đủ điều kiện hoặc subagent tùy chỉnh cùng provider ở Lượt 1; một phiên `"same-provider-auto"` đang ấm bắt đầu với không công cụ đủ điều kiện sẽ giữ trạng thái ngủ đông không có cầu nối cho đến khi kết nối lại phiên hoặc đổi model/provider; bỏ qua `claude-acp` / `github-copilot` hoặc đặt `"optIn": false` nếu bạn không muốn kích hoạt các adapter tương thích đó):

```jsonc
{
  "plugins": [
    {
      "package": "hmoc-steward-acp",
      "options": {
        "harnesses": {
          "devin": { "bridge": "same-provider" },
          "antigravity": { "bridge": "same-provider" },
          "cursor": { "bridge": "same-provider" },
          "claude-acp": { "optIn": true, "bridge": "same-provider" },
          "github-copilot": { "optIn": true, "bridge": "same-provider-auto" }
        }
      }
    }
  ]
}
```

**3. Đường dẫn binary tùy chỉnh và lưu deny thường:**

```jsonc
{
  "plugins": [
    {
      "package": "hmoc-steward-acp",
      "options": {
        "granularDenyPolicy": "persist-plain-reject",
        "harnesses": {
          "devin": { "bin": "devin" },
          "antigravity": {
            "bin": "/opt/antigravity-acp/agy_acp_server.par",
            "bridge": true
          }
        }
      }
    }
  ]
}
```

**4. Bật hoặc giữ tắt tường minh adapter tương thích** — kích hoạt Claude Agent ACP và giữ tắt tường minh GitHub Copilot (hữu ích khi bạn có sẵn biến môi trường hoặc thông tin đăng nhập nhưng vẫn muốn giữ tắt):

```jsonc
{
  "plugins": [
    {
      "package": "hmoc-steward-acp",
      "options": {
        "harnesses": {
          "claude-acp": { "optIn": true },
          "github-copilot": { "optIn": false }
        }
      }
    }
  ]
}
```

**5. Tắt riêng cho từng dự án** — tắt Steward trong một kho mã mà không sửa cấu hình toàn cục (bí danh cũ `"-hivemind-steward-oc-devin"` vẫn được hỗ trợ kèm cảnh báo ngừng khuyến nghị):

```json
{ "plugins": ["-hmoc-steward-acp"] }
```

### Bảng tham chiếu đầy đủ tùy chọn và cờ cài đặt

| Tùy chọn / Cờ | Giá trị hợp lệ | Mặc định | Tác dụng |
|---|---|---|---|
| `harnesses.<id>.bin` | Đường dẫn hoặc tên lệnh thực thi | Tự phát hiện | Ghi đè tường minh cho `devin`, `antigravity`, `claude-acp`, `cursor`, hoặc `github-copilot`. Báo lỗi ngay nếu không phân giải được, không rơi sang ứng viên khác. |
| `harnesses.<id>.bridge` | `true` \| `false` \| `"same-provider"` \| `"same-provider-auto"` | `true` | Điều khiển cầu nối loopback dùng chung `opencode_subagent` / `opencode_subagent_cancel` và gọi công cụ host qua cầu nối. `true` cho phép gọi xuyên provider; `"same-provider"` / `"same-provider-auto"` chặn Harness ACP ngoại lai khác; `false` tắt cầu nối đóng an toàn. Với `"same-provider-auto"`, một phiên đang ấm bắt đầu với không công cụ đủ điều kiện sẽ giữ trạng thái ngủ đông không có cầu nối cho đến khi kết nối lại phiên hoặc đổi model/provider. |
| `harnesses.<id>.optIn` | `true` \| `false` | `false` (tự bảo toàn nếu đã cấu hình trước đó) | Bật hoặc giữ tắt tường minh adapter tương thích (`claude-acp` hoặc `github-copilot`). Người dùng đã có thông tin đăng nhập, đường dẫn ghi đè, biến môi trường hoặc tham chiếu agent sẵn vẫn được giữ hoạt động tự động trừ khi đặt `"optIn": false`. Tuân theo cùng quy tắc ưu tiên theo từng trường như `bin` và `bridge`, nên khi bạn thay đổi `optIn` trong `opencode.json(c)`, giá trị mới sẽ ghi đè các bật/tắt cũ trên giao diện. Bị bỏ qua kèm cảnh báo trên các provider mặc định (`devin`, `antigravity`, `cursor`). |
| `granularDenyPolicy` | `"explicit-only"` \| `"persist-plain-reject"` | `"explicit-only"` | Khóa cấp cao nhất. `"explicit-only"` giữ từ chối thường chỉ có hiệu lực một lần; `"persist-plain-reject"` lưu deny chi tiết theo dự án và tài khoản. |
| `HMOC_STEWARD_STARTUP_DISCOVERY` | `"off"` (biến môi trường) | Không đặt (bật) | Bỏ qua phép dò model lúc khởi động cho một tiến trình OpenCode. |
| `--scope` | `global` \| `project` | `global` | Chọn cấu hình đích toàn cục hay dự án (loại trừ lẫn nhau với `--project` khi đặt `global`). |
| `--project [dir]` | Đường dẫn thư mục (tùy chọn) | Thư mục hiện tại | Ghi/kiểm tra tệp cấu hình dự án đã phân giải (`opencode.json` hoặc `.opencode/opencode.jsonc` / `.opencode/opencode.json` sẵn có). Giữ nguyên `--project` trên mọi lệnh theo dự án. |
| `--spec <spec>` | Đường dẫn checkout cục bộ hoặc tên gói | `"hmoc-steward-acp"` | Giá trị gói ghi vào `plugins` (dùng `"$(pwd)"` hoặc `(Get-Location).Path` cho bản build cục bộ từ GitHub). |
| `--configure [--reset]` | Cờ (chỉ terminal TTY tương tác) | Tắt | Mở trình cấu hình CLI có hướng dẫn (chọn preset hoặc tùy chỉnh từng bước); xem trước thay đổi, giữ chú thích JSONC và bộ chọn tắt, đóng an toàn trong non-TTY/CI. Thêm `--reset` cùng `--configure` để xóa `optIn` và đường dẫn binary đã lưu (bị từ chối nếu thiếu `--configure`). |
| `--check` | Cờ (chỉ đọc) | Tắt | In phiên bản OpenCode V2, các binary Harness tìm thấy và tệp cấu hình đích mà không ghi tệp (không chứng minh `dist/tui.js` hay trạng thái đăng nhập). |
| `--diagnostics [--json]` | Cờ (chỉ đọc) | Tắt | Xuất báo cáo tương thích đã ẩn đường dẫn home và bí mật (`--json` cho JSON thô), chỉ kèm liên kết báo lỗi điền sẵn khi có xung đột thật. |
| `--force` | Cờ | Tắt | Cho phép ghi trì hoãn **chỉ** khi mã thoát `2` do không có Harness hoạt động nào được phân giải (không vượt qua ghi đè tường minh sai; luôn giữ `--project` cho phạm vi dự án). |
| `--version` | Cờ | Tắt | In phiên bản gói CLI đang chạy và thoát. |

Bên trong `harnesses.<id>`, các khóa hoạt động là `bin`, `bridge` và (riêng cho adapter tương thích) `optIn`. `harnesses.claude` (ánh xạ sang `harnesses["claude-acp"]`), `harnesses["grok-build"]` và `harnesses.grok` (ánh xạ sang `harnesses.cursor`) phát cảnh báo ngừng khuyến nghị và ánh xạ về ID chuẩn; khóa cũ `models` và `runtimeVariant` (GitHub Copilot dùng trực tiếp `@github/copilot --acp`) cùng các khóa mới chưa ngừng hỗ trợ chỉ ghi cảnh báo rồi bỏ qua, còn các khóa có dạng thông tin xác thực đã biết cùng các khóa đã ngừng hỗ trợ (như `enabled`, khóa bỏ qua quyền hoặc khóa chọn model/thinking) đều làm từ chối nạp plugin kèm tên khóa.

## Tính năng nổi bật

### 1. Ba Harness ACP mặc định và hai adapter tương thích bật theo yêu cầu

**Devin** (`devin`), **Antigravity** (`antigravity`) và **Cursor / Grok Build** (`cursor`) được đăng ký sẵn mặc định. **Claude Agent ACP** (`claude-acp`) và **GitHub Copilot** (`github-copilot-acp`) là các **adapter tương thích bật theo yêu cầu** giúp người dùng đã sử dụng provider Claude và GitHub Copilot tích hợp sẵn của OpenCode không bị trùng mục chọn model hay mục đăng nhập.

- **Cách bật hoặc tắt adapter tương thích:** Đặt `"optIn": true` (hoặc `"optIn": false` để giữ tắt tường minh) trong `options.harnesses["claude-acp"]` hoặc `options.harnesses["github-copilot"]` ở `opencode.json(c)`, hoặc bật/tắt trực tiếp trong `/acp-harnesses` (hiển thị nhãn `[OFF · compat]` khi đang tắt).
- **Tự động bảo toàn cấu hình cũ:** Nếu bạn đã có thông tin đăng nhập lưu sẵn, đường dẫn binary ghi đè, biến môi trường (`CLAUDE_ACP_BIN`, `CLAUDE_CODE_ACP`, `COPILOT_ACP_BIN`) hoặc tham chiếu agent cho một adapter tương thích, Steward tự động giữ adapter đó hoạt động trừ khi bạn đặt `"optIn": false`.

Mỗi Harness hoạt động được đăng ký làm một provider trong OpenCode với biến môi trường cô lập và quy trình đăng nhập riêng của nhà cung cấp. Xem bảng chuẩn duy nhất tại [Điều kiện tiên quyết và đăng nhập chính thức của năm nhà cung cấp](./support.vi.md#điều-kiện-tiên-quyết-và-đăng-nhập-chính-thức-của-năm-nhà-cung-cấp) để lấy liên kết tải chính thức, yêu cầu `Node >= 22` cho tuyến npm Claude ACP / Copilot CLI và hướng dẫn xác minh danh tính tài khoản. Khám phá khởi động không bao giờ tự tải runner; dự phòng `npx` ghim phiên bản chỉ chạy theo yêu cầu.

| Harness | Trạng thái mặc định | Provider OpenCode | Agent ủy quyền | Thứ tự phân giải cục bộ (dự phòng `npx` tách riêng) | Đăng nhập |
|---|---|---|---|---|---|
| **Devin** | Mặc định | `devin` | `devin-delegate` | `harnesses.devin.bin`, rồi `DEVIN_BIN`, rồi `devin acp` (`PATH` / vị trí cài chuẩn) | `devin auth login` hoặc `WINDSURF_API_KEY` |
| **Antigravity** | Mặc định | `antigravity` | `antigravity-delegate` | `AGY_ACP_BIN`, rồi `harnesses.antigravity.bin`, rồi `agy acp`, sau đó mới dự phòng `agy_acp_server.par` (macOS) / `agy_acp_server.exe` (Windows) `1.4.3` đã kiểm chứng (trên Linux, hãy cài `agy` hoặc đặt `AGY_ACP_BIN` / `harnesses.antigravity.bin`) | `agy acp --login`, `/connect`, ACP `authenticate`, hoặc `GEMINI_API_KEY` |
| **Cursor / Grok Build** | Mặc định | `cursor` | `cursor-delegate` | `CURSOR_AGENT_BIN` / `GROK_AGENT_BIN`, rồi `harnesses.cursor.bin` (alias `harnesses["grok-build"]` / `harnesses.grok`), rồi `cursor-agent`, `agent`, `grok`, hoặc `~/.grok/bin/agent-host` cục bộ (`2026.12.10` / Grok Build `2.x`, không tự tải gói chưa kiểm chứng) | `grok login`, `cursor-agent login`, `XAI_API_KEY`, hoặc `CURSOR_API_KEY` |
| **Claude Agent ACP** | Tương thích (bật chủ động) | `claude-acp` | `claude-acp-delegate` | `CLAUDE_ACP_BIN` / `CLAUDE_CODE_ACP`, rồi `harnesses["claude-acp"].bin`, rồi `claude-agent-acp` cục bộ (dự phòng theo yêu cầu: `npx -y @agentclientprotocol/claude-agent-acp@0.118.1`, `Node >= 22`) | `claude auth login` hoặc `ANTHROPIC_API_KEY` |
| **GitHub Copilot** | Tương thích (bật chủ động) | `github-copilot-acp` | `github-copilot-delegate` | `COPILOT_ACP_BIN`, rồi `harnesses["github-copilot"].bin`, rồi `copilot --acp` cục bộ (dự phòng theo yêu cầu: `npx -y @github/copilot@1.0.129 --acp` với `Node >= 22`) | `copilot login` / `/login`, GitHub Copilot OAuth, hoặc `COPILOT_GITHUB_TOKEN` / `GITHUB_TOKEN` |

> **Chọn giữa `google-ai-plan` tích hợp và `antigravity/*` của Steward:** Provider thử nghiệm `google-ai-plan` tích hợp sẵn trong OpenCode kết nối gói Google AI Ultra hợp lệ với các model Gemini mà không cần plugin, áp dụng [Unpaid Services Terms](https://ai.google.dev/gemini-api/terms#unpaid-services) của Google. Dùng `antigravity/*` của Steward khi bạn muốn OpenCode chạy qua Antigravity CLI hoặc máy chủ ACP cục bộ và dùng các model mà máy chủ đó quảng bá, lưu ý tài khoản cá nhân của Antigravity CLI vẫn cho phép thu thập dữ liệu Interactions trừ khi bạn tắt trong cài đặt (điều khoản doanh nghiệp, Workspace và GCP áp dụng riêng). Xem [Google AI Ultra và Antigravity](./support.vi.md#google-ai-ultra-và-antigravity), [OpenCode Providers](https://opencode.ai/docs/providers/#google) và [kho tài liệu Antigravity CLI chính thức](https://github.com/google-antigravity/antigravity-cli).

### 2. Khám phá danh mục lúc khởi động không cần thiết lập

- **Không cần wizard hay lượt prompt thử:** Khi nạp plugin, `hmoc-steward-acp` chạy phép dò khởi động giới hạn (`session/new` với không khung `session/prompt` và không tự đăng nhập) rồi chỉ công bố các model và biến thể effort mà máy chủ thực sự quảng bá.
- **Biến thể effort chính xác:** Chọn `provider/model` hoặc `provider/model#variant` (ví dụ `devin/swe-2-high#max`) ngay trong model picker của OpenCode.
- **Dòng `nd-delegate` & mặc định Copilot miễn phí:** Khi đã khám phá được model cụ thể, `nd-delegate` được đánh dấu ngừng khuyến nghị khỏi model picker nhưng vẫn phân giải được khi chỉ định trực tiếp. Khi chưa có danh mục lưu đệm, dòng này giữ hoạt động dưới nhãn **Foreign-default route**, và hiển thị **Auto / Account default** với các tài khoản đã xác thực không liệt kê model như GitHub Copilot miễn phí `1.0.129`.
- **Bỏ qua theo tiến trình:** Đặt `HMOC_STEWARD_STARTUP_DISCOVERY=off` để tắt phép dò khởi động cho một tiến trình.

### 3. Model toàn phiên, công cụ host cầu nối và ủy quyền phiên con qua `subagent`

- **Chế độ toàn phiên:** Chọn `devin/<model>`, `antigravity/<model>`, hoặc `cursor/<model>` (cùng `claude-acp/<model>` hoặc `github-copilot-acp/<model>` khi đã bật chủ động) trong model picker để chạy mọi lượt của phiên trên Harness đó.
- **Công cụ host OpenCode qua cầu nối phiên cục bộ:** Các phiên ACP ngoại lai trên những provider được hỗ trợ (`devin`, `antigravity`, `cursor`) có thể gọi các công cụ host hợp lệ của OpenCode — `execute` (trong Code Mode), `question`, `skill` và các công cụ plugin tùy chỉnh tương thích — song song với `opencode_subagent` và `opencode_subagent_cancel` theo cơ chế đánh thức trước, giữ nguyên quyền OpenCode, thẻ công cụ, lỗi trả về trung thực và hủy giữa lượt mà không tạo thẻ quan sát trùng lặp.
- **Ranh giới công cụ:** Các công cụ tệp và shell tích hợp sẵn của nhà cung cấp (`read`, `edit`, `write`, `shell`) tiếp tục chạy bên trong chính CLI của nhà cung cấp và nằm ngoài các hook công cụ host và hook shell của OpenCode.
- **Chế độ phiên con:** Yêu cầu agent gọi công cụ `subagent` tích hợp của OpenCode với `agent: "devin-delegate"`, `"antigravity-delegate"`, hoặc `"cursor-delegate"` (cùng `"claude-acp-delegate"` hoặc `"github-copilot-delegate"` khi đã bật chủ động), kèm `model` và `background: true` tùy chọn.
- **Tiếp tục và hủy mượt mà:** Truyền `sessionID` trả về để nối lại hội thoại con qua `session/load` khi Harness hỗ trợ. Hủy lượt đang chạy sẽ gửi `session/cancel` tới phiên ngoại lai và chờ tất toán.

### 4. Đồng bộ đa tài khoản `/connect`, compaction và khôi phục sau khởi động lại

- **Đồng bộ tài khoản gốc:** Tài khoản đăng nhập qua `/connect` của OpenCode được đồng bộ hai chiều với giao diện quản lý provider mà không cần sao chép thông tin xác thực thủ công, cùng thư mục cô lập theo từng tài khoản (bao gồm `GROK_HOME` và `APPDATA`/`LOCALAPPDATA` trên Windows).
- **OpenCode sở hữu bản ghi hội thoại:** OpenCode giữ toàn bộ lịch sử tin nhắn, diff, phần công cụ và checkpoint.
- **Liên tục qua `/compact` và khởi động lại:** Khi bạn chạy `/compact` hoặc khởi động lại OpenCode, các phiên gắn kết vẫn tiếp tục được, giữ nguyên quyền của agent đang hoạt động và xoay vòng sạch sang phiên ngoại lai mới khi cần mà không mất ngữ cảnh.

### 5. Quản lý trực quan qua TUI, Desktop GUI và CLI

- **TUI và Desktop GUI:** Chạy `/acp-harnesses` (alias `/harnesses` và `/acp`, lệnh `steward.acp.harnesses`) trong TUI, hoặc mở **Settings** > **ACP Harnesses** trong Desktop GUI (`gui/plugin.toml`, contract `1.22`, yêu cầu OpenCode `>= 2.6.0`; server và TUI vẫn tương thích OpenCode V2 `>=2.1.4 <3`).
- **CLI có hướng dẫn và mẫu cấu hình:** Chạy `--configure` để cấu hình từng bước qua terminal hoặc chép mẫu `opencode.json` đã kiểm chứng tại mục [Cấu hình dễ dàng và toàn bộ tùy chọn](#cấu-hình-dễ-dàng-và-toàn-bộ-tùy-chọn).

### 6. Quyền chuẩn hóa xuyên Harness, lưu `Allow always` theo dự án và chẩn đoán

- **Quy tắc OpenCode luôn quyết định:** Yêu cầu `session/request_permission` từ phiên ngoại lai (kể cả từ subagent nội bộ của Harness) đi qua pipeline quyền của OpenCode, nơi `deny` tường minh và các mốc bảo vệ bí mật (`.env`, `.ssh`, `.aws`, kho xác thực) luôn có hiệu lực và chấp thuận một lần không bao giờ tự nâng thành luôn cho phép.
- **Lưu `Allow always` theo dự án:** Khi bạn chọn **Allow always** cho lệnh shell đơn sạch (chỉ lưu đúng lệnh nguyên văn, không tự mở rộng wildcard) hoặc origin web (`https://host/*`), OpenCode lưu vào kho quyền theo dự án và tôn trọng chính sách save/auto của OpenCode. Từ chối thường mặc định chỉ áp dụng một lần (`granularDenyPolicy: "explicit-only"`).
- **Giới hạn workspace và chẩn đoán đa nền tảng:** Thao tác đọc và ghi tệp phía client xác minh đường dẫn chuẩn `realpath` trên macOS, Linux, WSL và Windows và không bao giờ nhận thông tin xác thực qua tùy chọn plugin. Kiểm tra chẩn đoán chỉ đọc bằng `node bin/hmoc-steward-acp.mjs --diagnostics` từ bản checkout cục bộ (hoặc `npx hmoc-steward-acp --diagnostics` sau khi xác minh phiên bản npm trực tiếp), vốn sẽ kèm liên kết [biểu mẫu Compatibility Conflict](https://github.com/shynlee04/hmoc-steward-acp/issues/new?template=harness_compat_conflict.yml) được điền sẵn khi phát hiện xung đột host hoặc Harness thật, hoặc ngay trong phiên OpenCode qua `hmoc_steward_doctor` và `/acp-doctor`. Xem [SECURITY.md](../SECURITY.md) để nắm đầy đủ mô hình an toàn.

## Yêu cầu và cách tắt plugin

- **OpenCode V2:** Cần có trên `PATH` (hoặc `~/.opencode/bin/opencode`) trong khoảng `@opencode/plugin` `>=2.1.4 <3` (baseline đã kiểm chứng `2.6.7`; Desktop/Web GUI Psychoscript yêu cầu `>= 2.6.0`). OpenCode V1 không được hỗ trợ.
- **Công cụ runtime và build từ mã nguồn:** `Node.js >= 20` cho trình cài đặt CLI (`git` và `Bun >= 1.3.0` khi clone và build từ mã nguồn GitHub). Các tuyến npm cho Claude Agent ACP và GitHub Copilot CLI yêu cầu `Node >= 22` (xem [Điều kiện tiên quyết và đăng nhập chính thức của năm nhà cung cấp](./support.vi.md#điều-kiện-tiên-quyết-và-đăng-nhập-chính-thức-của-năm-nhà-cung-cấp)).
- **Ít nhất một Harness hoạt động:** Phân giải được qua `PATH`, biến môi trường, `harnesses.<id>.bin`, hoặc bản dự phòng `1.4.3` của Antigravity trên macOS/Windows. Khi không có Harness hoạt động nào được phân giải, chỉ truyền `--force` sau khi xác nhận ghi cấu hình trì hoãn (`node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --project /path/to/repo --force` cho cấu hình dự án, hoặc `node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --force` cho phạm vi toàn cục).
- **Nâng cấp từ `<= 0.8.1`:** ID đăng ký plugin nay thống nhất là `hmoc-steward-acp`. Lần khởi động đầu tiên tự sao chép một lần dữ liệu trên đĩa (`provider-secrets.json`, `accounts/`, `antigravity-acp/`, `owned-processes/` — chỉ chép tệp còn thiếu, quyền riêng tư, giữ nguyên thư mục cũ). Tùy chọn khai báo trong `opencode.json(c)` và tài khoản `/connect` của OpenCode được giữ tự động; vì OpenCode phân tách KV plugin theo ID, trạng thái chỉ nằm trong KV (binding phiên trước `0.9.0`, danh mục lưu đệm, ghi đè chỉ lưu trên giao diện `/acp-harnesses`, deny chi tiết đã lưu và chỉ mục tài khoản cục bộ trong KV) sẽ khởi tạo sạch dưới `hmoc-steward-acp`.

Để tắt plugin mà không gỡ cài đặt, loại trừ ID đăng ký của plugin trong `opencode.json` (bí danh cũ `"-hivemind-steward-oc-devin"` vẫn được hỗ trợ kèm cảnh báo ngừng khuyến nghị):

```json
{ "plugins": ["-hmoc-steward-acp"] }
```

## Tài liệu hướng dẫn

- [Hướng dẫn bắt đầu nhanh](./quickstart.vi.md) ([English](./quickstart.md)) — điều kiện tiên quyết, cài đặt 1 lệnh, cấu hình dễ dàng, lưu ý bảo mật `opencode/big-pickle` và lượt chạy đầu tiên
- [Hướng dẫn vận hành](./operations.vi.md) ([English](./operations.md)) — khám phá khởi động, chọn model, phiên con, quyền và tùy chọn
- [Tham chiếu hỗ trợ và an toàn](./support.vi.md) ([English](./support.md)) — chẩn đoán lỗi, doctor, so sánh `google-ai-plan` và `antigravity/*`, ranh giới xác thực, khôi phục và giới hạn nền tảng
- [Hướng dẫn cài đặt nhờ trợ lý AI](./agent-install.vi.md) ([English](./agent-install.md)) — mẫu lệnh copy-paste và danh sách kiểm tra cho trợ lý AI
- [Skill cài đặt tự động](../skills/hmoc-steward-acp-onboarding/SKILL.md) — tệp `SKILL.md` độc lập cho trợ lý lập trình AI
- [Nhật ký thay đổi](../CHANGELOG.md) · [Bảo mật](../SECURITY.md) · [Giấy phép](../LICENSE)

## Phạm vi phân phối và kho mã nguồn

Cài đặt `hmoc-steward-acp` qua npm (`opencode plugin add hmoc-steward-acp` / `npx hmoc-steward-acp`, luôn được đồng bộ với bản phát hành GitHub qua quy trình release — kiểm tra phiên bản đang phát hành bất cứ lúc nào bằng `npm view hmoc-steward-acp version` hoặc huy hiệu npm trực tiếp ở trên), hoặc từ kho mã nguồn GitHub công khai tại [github.com/shynlee04/hmoc-steward-acp](https://github.com/shynlee04/hmoc-steward-acp) (xem mục [Cài đặt nhanh](#cài-đặt-nhanh)). Kho mã nguồn phân phối mã nguồn runtime sạch, bộ kiểm thử gốc, CI và tài liệu dành cho người dùng cuối. Kho này **không** mở tiếp nhận đóng góp mã nguồn hay pull request từ bên ngoài.

## Tài trợ, giới thiệu và kênh cộng đồng

`hmoc-steward-acp` hoàn toàn miễn phí để cài đặt và sử dụng. Mọi tính năng hoạt động giống hệt nhau dù bạn có ủng hộ hay dùng liên kết giới thiệu hay không; sử dụng liên kết giới thiệu sẽ hỗ trợ tác giả mà bạn không tốn thêm chi phí.

| Kênh | Liên kết | Ghi chú |
|---|---|---|
| **Ko-fi** | [ko-fi.com/shynlee04](https://ko-fi.com/shynlee04) | Ủng hộ trực tiếp một lần hoặc hằng tháng |
| **Buy Me a Coffee** | [buymeacoffee.com/shynlee04l](https://buymeacoffee.com/shynlee04l) | Ủng hộ trực tiếp một ly cà phê |
| **Freebuff** *(giới thiệu)* | [freebuff.com/?ref=…](https://freebuff.com/?ref=ref-6c980d54-a29a-4270-a160-35f13e62a2ff) | Công cụ lập trình bên thứ ba (liên kết giới thiệu của tác giả; không phải Harness đi kèm Steward) |
| **Zap GLM** *(giới thiệu)* | [z.ai/subscribe?ic=…](https://z.ai/subscribe?ic=LTWUT4H2RS) | Công cụ lập trình bên thứ ba (liên kết giới thiệu của tác giả; không phải Harness đi kèm Steward) |
| **Kênh YouTube** | [youtube.com/@Elecosys](https://www.youtube.com/@Elecosys) | Video hướng dẫn, demo và giới thiệu bản phát hành |
| **Video demo YouTube** | [youtu.be/tgTFweV7bLo](https://youtu.be/tgTFweV7bLo) | Video giới thiệu sản phẩm |
| **Cổng thông tin dự án** | [hivemind-portal.vercel.app/vi](https://hivemind-portal.vercel.app/vi) | Cổng thông tin chính thức của dự án |
| **Kho GitHub** | [github.com/shynlee04/hmoc-steward-acp](https://github.com/shynlee04/hmoc-steward-acp) | Kho mã nguồn và nhánh chính |
