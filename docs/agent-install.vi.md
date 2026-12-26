# Hướng dẫn cài đặt nhờ trợ lý AI

> [!NOTE]
> English is canonical ([agent-install.md](./agent-install.md)). Bản tiếng Anh là bản chuẩn; hướng dẫn tiếng Việt này luôn được đồng bộ với nhánh chính trên GitHub.

Dùng hướng dẫn này khi bạn muốn trợ lý lập trình AI — hoặc một câu lệnh dán nhanh trong OpenCode — kiểm tra điều kiện tiên quyết, cài `hmoc-steward-acp`, cấu hình `opencode.json` và xác minh các Harness một cách an toàn.

## 1. Cách A: Nạp skill cài đặt tự động

Nếu trợ lý của bạn hỗ trợ `SKILL.md`, hãy chép [skills/hmoc-steward-acp-onboarding/SKILL.md](../skills/hmoc-steward-acp-onboarding/SKILL.md) vào thư mục skill cá nhân hoặc của dự án (ví dụ `.opencode/skills/hmoc-steward-acp-onboarding/SKILL.md`). Sau đó hãy yêu cầu trợ lý cài đặt `hmoc-steward-acp`.

## 2. Cách B: Câu lệnh copy-paste cho trợ lý AI

Nếu bạn mở phiên trợ lý mới mà chưa nạp tệp skill, hãy dán nguyên văn prompt sau:

```text
Giúp tôi cài đặt và kiểm tra hmoc-steward-acp (qua npm đã xác minh phiên bản trực tiếp hoặc mã nguồn GitHub nhánh main) cho OpenCode V2 bằng đúng các lệnh không tương tác và cờ đã xác minh:
1. Chạy chẩn đoán và cấu hình bên trong đúng môi trường runtime của máy chủ OpenCode (ví dụ trong WSL khớp với checkout và PATH của máy chủ; không trộn PATH Windows với máy chủ OpenCode trong WSL). Không bao giờ ghim phiên bản npm chưa kiểm chứng; kiểm tra `npm view hmoc-steward-acp version` trước khi dùng npm (ổn định, đồng bộ với bản phát hành GitHub, chỉ cần Node.js >= 20, không cần Bun). Tuyệt đối không truyền `--configure` trong shell non-TTY của trợ lý AI — `--configure` là menu tương tác TTY dành riêng cho terminal của người dùng và tự đóng an toàn trong môi trường non-TTY.
2. Nếu đã có bản checkout hmoc-steward-acp cục bộ, chẩn đoán chỉ đọc trước mà không sửa cấu hình: chạy `node bin/hmoc-steward-acp.mjs --check --project /path/to/repo` (bỏ `--project /path/to/repo` cho phạm vi toàn cục) rồi tóm tắt phiên bản OpenCode V2, đường dẫn tệp cấu hình đích đã phân giải và trạng thái năm Harness (`devin`, `antigravity`, `claude-acp`, `cursor` / Grok Build, `github-copilot`) (lưu ý riêng `--check` không chứng minh sự tồn tại của `dist/tui.js` hay trạng thái đăng nhập). Nếu có xung đột tương thích, chạy thêm `node bin/hmoc-steward-acp.mjs --diagnostics --project /path/to/repo` (bỏ `--project /path/to/repo` cho phạm vi toàn cục) để xuất báo cáo đã ẩn bí mật (hoặc dùng `hmoc_steward_doctor` / `/acp-doctor` khi plugin đã nạp trong OpenCode).
3. Khi cài mới, chỉ chọn MỘT phạm vi loại trừ lẫn nhau (toàn cục hoặc dự án):
   - Tuyến npm nhanh (không cần Bun; kiểm tra `npm view hmoc-steward-acp version` trước): `opencode plugin add hmoc-steward-acp` hoặc `npx hmoc-steward-acp` (thêm `--project /path/to/repo` cho phạm vi dự án). Không dùng `opencode plugin add github:...` (lỗi bước chuẩn bị build git-dependency) hoặc `npx github:...` (npm 12 chặn mặc định với `allow-git=none`).
   - Tuyến mã nguồn GitHub `main` (yêu cầu `git`, `Bun >= 1.3.0`, `Node.js >= 20`; các tuyến npm Claude ACP / Copilot CLI yêu cầu `Node >= 22`, xem `docs/support.vi.md`): ưu tiên clone `https://github.com/shynlee04/hmoc-steward-acp.git` vào `~/.local/share/hmoc-steward-acp` (`$env:LOCALAPPDATA\hmoc-steward-acp` trên Windows PowerShell) rồi chạy script cục bộ `scripts/install.sh` / `scripts/install.ps1` (hoặc kiểm tra script gốc `https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.sh` / `https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.ps1` trước khi chạy cục bộ; với phạm vi dự án trên PowerShell, bọc `$env:HMOC_PROJECT_DIR="C:\path\to\repo"` trong `try { ... } finally { Remove-Item Env:HMOC_PROJECT_DIR -ErrorAction SilentlyContinue }`), hoặc chạy thủ công `bun install --frozen-lockfile`, `bun scripts/build-npm.ts` và `node bin/hmoc-steward-acp.mjs --spec "$(pwd)"` (dùng `--spec (Get-Location).Path` trên PowerShell; thêm `--project /path/to/repo` cho phạm vi dự án). Nếu clone hoặc build lỗi — hoặc thiếu `dist/tui.js` — hãy dừng lại mà không sửa bất kỳ đăng ký `opencode.json` đang hoạt động nào.
4. Mã thoát `2` có hai nguyên nhân riêng biệt (ghi đè tường minh sai, hoặc không phân giải được Harness hoạt động nào — bao gồm trường hợp máy chỉ có Claude Agent ACP hoặc GitHub Copilot chưa bật); chỉ truyền `--force` khi không phân giải được Harness hoạt động nào, chỉ khi tôi xác nhận rõ ràng, và luôn giữ nguyên `--project` khi cấu hình dự án. Thay thế mục `hmoc-steward-acp` cũ thay vì thêm bản trùng, và giữ nguyên bộ chọn tắt plugin sẵn có (`"-hmoc-steward-acp"` / `"-hivemind-steward-oc-devin"`).
5. Tuyệt đối không ghi API key, token, `enabled` hay các khóa đã ngừng hỗ trợ khác (như khóa bỏ qua quyền hoặc khóa chọn model/thinking) vào `opencode.json`. Bên trong `plugins[].options.harnesses.<id>`, các khóa hoạt động là `bin`, `bridge` (`boolean | "same-provider" | "same-provider-auto"`) và (riêng cho adapter tương thích bật chủ động `claude-acp` và `github-copilot`) `optIn` (`true` hoặc `false`); khóa cấp cao nhất `granularDenyPolicy` nhận `"explicit-only"` (mặc định) hoặc `"persist-plain-reject"`.
6. Sau khi cấu hình xong, nhắc tôi chạy `opencode reload`, lưu ý rằng `devin`, `antigravity` và `cursor` được đăng ký mặc định còn `claude-acp` và `github-copilot-acp` là adapter tương thích bật chủ động (hiển thị `[OFF · compat]` trong `/acp-harnesses` trừ khi bật qua `"optIn": true` hoặc được tự bảo toàn từ cấu hình/thông tin đăng nhập sẵn), cho tôi biết có thể tự chạy `--configure` (hoặc `--configure --reset` để xóa `optIn` và đường dẫn binary đã lưu) trong terminal tương tác hoặc mở `/acp-harnesses` (TUI) / Settings > ACP Harnesses (Desktop GUI, yêu cầu OpenCode >= 2.6.0) để chỉnh tùy chọn và kiểm tra đăng nhập cùng danh sách model (kể cả Auto / Account default trên GitHub Copilot miễn phí), đồng thời xác minh danh tính tài khoản công việc trực tiếp trong CLI nhà cung cấp trước khi gửi mã nguồn nhạy cảm.
```

## 3. Tham chiếu lệnh cài đặt và tùy chọn hợp lệ

Trợ lý chỉ nên dùng đúng các lệnh **không tương tác** dưới đây (xem [Điều kiện tiên quyết và đăng nhập chính thức của năm nhà cung cấp](./support.vi.md#điều-kiện-tiên-quyết-và-đăng-nhập-chính-thức-của-năm-nhà-cung-cấp) để lấy liên kết cài CLI và lưu ý `Node >= 22`, và [Cấu hình dễ dàng và toàn bộ tùy chọn](./quickstart.vi.md#6-cấu-hình-dễ-dàng-và-toàn-bộ-tùy-chọn) cho các mẫu cấu hình sẵn).

> **Rào chắn cho trợ lý AI và khi lỗi:**
> - **Chỉ chạy lệnh không tương tác:** Trợ lý dùng npm đã xác minh (`opencode plugin add hmoc-steward-acp` / `npx hmoc-steward-acp`), hoặc clone + chạy script cục bộ `scripts/install.sh` / `scripts/install.ps1` (hoặc kiểm tra script gốc trước khi chạy), hoặc clone thủ công + `node bin/hmoc-steward-acp.mjs --spec ...`. **Không bao giờ truyền `--configure` trong shell non-TTY của trợ lý AI** — `--configure` là trình cấu hình TTY tương tác cho terminal người dùng và tự đóng an toàn trong môi trường non-TTY/CI để không bị treo.
> - **Môi trường WSL / máy chủ OpenCode:** Luôn chạy bên trong môi trường runtime của máy chủ OpenCode (ví dụ trong WSL khớp với checkout và `PATH` của máy chủ, không trộn `PATH` Windows với máy chủ WSL).
> - **Dừng mà không ghi đè khi lỗi:** Nếu clone hoặc `bun scripts/build-npm.ts` lỗi — hoặc thiếu `dist/tui.js` — hãy dừng lại mà không sửa bất kỳ đăng ký `opencode.json` đang hoạt động nào.
> - **Giữ nguyên bộ chọn tắt plugin:** Bảo toàn các bộ chọn tắt sẵn có (`"-hmoc-steward-acp"` / `"-hivemind-steward-oc-devin"`). Luôn kiểm tra `npm view hmoc-steward-acp version` trước khi dùng lệnh npm.

### Cài 1 lệnh từ GitHub (ưu tiên clone + script cục bộ cho trợ lý, hoặc kiểm tra script gốc trước)

Với trợ lý tự động, hãy ưu tiên clone kho mã nguồn trước rồi chạy script cục bộ (`scripts/install.sh` / `scripts/install.ps1`) hoặc kiểm tra nội dung script gốc ([install.sh](https://github.com/shynlee04/hmoc-steward-acp/blob/main/scripts/install.sh) / [install.ps1](https://github.com/shynlee04/hmoc-steward-acp/blob/main/scripts/install.ps1)) trước khi chạy cục bộ. Yêu cầu `git`, `Bun >= 1.3.0` và `Node.js >= 20` (chưa có Bun? dùng tuyến npm bên dưới). Chọn **một** phạm vi loại trừ lẫn nhau:

- **macOS / Linux / WSL — phạm vi toàn cục** (lệnh 1 dòng cho terminal người dùng, hoặc clone rồi chạy `bash ~/.local/share/hmoc-steward-acp/scripts/install.sh --dir ~/.local/share/hmoc-steward-acp`):
  ```bash
  curl -fsSL https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.sh | bash
  ```
- **macOS / Linux / WSL — phạm vi dự án** (ghi tệp cấu hình dự án đã phân giải — `opencode.json` hoặc `.opencode/opencode.jsonc` / `.opencode/opencode.json` sẵn có):
  ```bash
  curl -fsSL https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.sh | bash -s -- --project /path/to/repo
  ```
- **Windows PowerShell — phạm vi toàn cục** (lệnh 1 dòng cho terminal người dùng, hoặc clone rồi chạy `& "$env:LOCALAPPDATA\hmoc-steward-acp\scripts\install.ps1" -InstallDir "$env:LOCALAPPDATA\hmoc-steward-acp"`):
  ```powershell
  irm https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.ps1 | iex
  ```
- **Windows PowerShell — phạm vi dự án** (an toàn cho phiên shell, tự dọn `HMOC_PROJECT_DIR`):
  ```powershell
  try { $env:HMOC_PROJECT_DIR="C:\path\to\repo"; irm https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.ps1 | iex } finally { Remove-Item Env:HMOC_PROJECT_DIR -ErrorAction SilentlyContinue }
  ```

### Clone, build thủ công và chẩn đoán chỉ đọc (kiểm soát từng bước)

Chẩn đoán chỉ đọc trên bản checkout sẵn có (không build, không ghi tệp; không chứng minh `dist/tui.js` hay đăng nhập):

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

Clone mã nguồn mới từ nhánh chính và build `dist/tui.js` (POSIX):

```bash
git clone --depth 1 https://github.com/shynlee04/hmoc-steward-acp.git ~/.local/share/hmoc-steward-acp
cd ~/.local/share/hmoc-steward-acp
bun install --frozen-lockfile
bun scripts/build-npm.ts
```

Chọn **một** phạm vi để ghi cấu hình (loại trừ lẫn nhau):

- **Phạm vi toàn cục từ mã nguồn:**
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)"
  ```
  Ghi trì hoãn đã xác nhận khi không phân giải được Harness hoạt động nào (chỉ phạm vi toàn cục):
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --force
  ```
- **Phạm vi dự án từ mã nguồn** (ghi vào tệp cấu hình dự án đã phân giải — `opencode.json` hoặc `.opencode/opencode.jsonc` / `.opencode/opencode.json` sẵn có; giữ nguyên `--project` trên mọi lệnh):
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --project /path/to/repo
  ```
  Ghi trì hoãn đã xác nhận khi không phân giải được Harness hoạt động nào (giữ nguyên `--project`):
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --project /path/to/repo --force
  ```

**Windows PowerShell — clone nhánh chính, build thủ công và chọn một phạm vi:**

```powershell
git clone --depth 1 https://github.com/shynlee04/hmoc-steward-acp.git "$env:LOCALAPPDATA\hmoc-steward-acp"
Set-Location "$env:LOCALAPPDATA\hmoc-steward-acp"
bun install --frozen-lockfile
bun scripts/build-npm.ts
```

- Phạm vi toàn cục (PowerShell):
  ```powershell
  node bin/hmoc-steward-acp.mjs --spec (Get-Location).Path
  ```
- Phạm vi dự án (PowerShell, giữ nguyên `--project` trên check, diagnostics, ghi cấu hình và `--force` khi không phân giải được Harness hoạt động nào):
  ```powershell
  node bin/hmoc-steward-acp.mjs --check --project "C:\path\to\repo"
  node bin/hmoc-steward-acp.mjs --spec (Get-Location).Path --project "C:\path\to\repo"
  ```

### Cài từ npm (nhanh, không cần Bun — kiểm tra phiên bản trực tiếp trước)

Ổn định và được đồng bộ với bản phát hành GitHub qua quy trình release (chỉ cần `Node.js >= 20`). Không dùng `opencode plugin add github:...` (trình cài đặt plugin của OpenCode lỗi ở bước chuẩn bị build dependency git) hay `npx github:...` (npm 12 chặn mặc định với `allow-git=none`). Xác minh phiên bản npm trực tiếp trước:

```bash
npm view hmoc-steward-acp version
opencode plugin add hmoc-steward-acp
```

- **Phạm vi toàn cục:**
  ```bash
  npx hmoc-steward-acp --check        # OpenCode V2, Harness và tệp cấu hình đích toàn cục
  npx hmoc-steward-acp --diagnostics  # báo cáo chẩn đoán đã ẩn bí mật (thêm --json cho JSON)
  npx hmoc-steward-acp                # kiểm tra điều kiện và ghi cấu hình toàn cục đã phân giải
  ```
  Ghi trì hoãn đã xác nhận khi không phân giải được Harness hoạt động nào (chỉ phạm vi toàn cục):
  ```bash
  npx hmoc-steward-acp --force
  ```
- **Phạm vi dự án** (ghi vào tệp cấu hình dự án đã phân giải — `opencode.json` hoặc `.opencode/opencode.jsonc` / `.opencode/opencode.json` sẵn có; giữ nguyên `--project` trên mọi lệnh):
  ```bash
  npx hmoc-steward-acp --check --project /path/to/repo        # OpenCode V2, Harness và tệp cấu hình dự án đã phân giải
  npx hmoc-steward-acp --diagnostics --project /path/to/repo  # báo cáo chẩn đoán cho phạm vi dự án đó
  npx hmoc-steward-acp --project /path/to/repo                # ghi cấu hình dự án đã phân giải
  ```
  Ghi trì hoãn đã xác nhận khi không phân giải được Harness hoạt động nào (giữ nguyên `--project`):
  ```bash
  npx hmoc-steward-acp --project /path/to/repo --force
  ```

Các cờ hỗ trợ: `--scope global|project`, `--project [dir]`, `--spec <spec>`, `--configure [--reset]` (chỉ dành cho terminal TTY tương tác của người dùng — không chạy trong shell non-TTY của trợ lý AI; `--reset` xóa `optIn` và đường dẫn binary đã lưu và cần đi kèm `--configure`), `--check`, `--diagnostics [--json]`, `--force`, và `--version`.

Khi cần ghi đè đường dẫn tệp thực thi, chế độ cầu nối, `optIn` cho adapter tương thích hoặc chính sách lưu deny, chỉ cấu hình các khóa hoạt động trong `opencode.json` (xem các mẫu chép-dán tại [Cấu hình dễ dàng và toàn bộ tùy chọn](./quickstart.vi.md#6-cấu-hình-dễ-dàng-và-toàn-bộ-tùy-chọn)):

```jsonc
{
  "plugins": [
    {
      "package": "hmoc-steward-acp",
      "options": {
        "granularDenyPolicy": "explicit-only",
        "harnesses": {
          "devin": {
            "bin": "devin",
            "bridge": true
          },
          "claude-acp": {
            "optIn": true
          }
        }
      }
    }
  ]
}
```

## 4. Quy tắc an toàn và lưu ý quyền riêng tư `opencode/big-pickle`

> [!IMPORTANT]
> **Lưu ý quyền riêng tư cho điểm cuối miễn phí `opencode/big-pickle`:** Nếu bạn chạy bước cài đặt hoặc phiên làm việc bằng model miễn phí không cần đăng nhập `opencode/big-pickle`, nội dung prompt, ngữ cảnh tệp và phản hồi có thể được nhà cung cấp ghi nhật ký và lưu giữ để đánh giá hoặc huấn luyện model. Tuyệt đối **không** gửi mã nguồn bí mật, tài sản độc quyền, dữ liệu nhạy cảm của khách hàng hoặc thông tin xác thực khi đang dùng `opencode/big-pickle`.

- Không bao giờ dán API key, OAuth token hay mật khẩu vào tùy chọn plugin trong `opencode.json`.
- Đăng nhập qua quy trình chính thức của từng Harness (`devin auth login`, `agy`, `claude auth login`, `grok login` / `cursor-agent login`, hoặc GitHub Copilot OAuth) hay qua `/acp-harnesses` và `/connect` của OpenCode.

## 5. Tài liệu liên quan

- Cài đặt từng bước, cấu hình dễ dàng và lượt ủy quyền đầu tiên: [Hướng dẫn bắt đầu nhanh](./quickstart.vi.md) ([English](./quickstart.md))
- Hành vi hằng ngày, phiên con và tùy chọn: [Hướng dẫn vận hành](./operations.vi.md) ([English](./operations.md))
- Chẩn đoán lỗi và ranh giới an toàn: [Tham chiếu hỗ trợ và an toàn](./support.vi.md) ([English](./support.md))
- Tổng quan và mô hình an toàn: [README](./README.vi.md) · [Security](../SECURITY.md)
