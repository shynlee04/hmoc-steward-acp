# Hướng dẫn cài đặt nhờ trợ lý AI

> [!NOTE]
> English is canonical ([agent-install.md](./agent-install.md)). Bản tiếng Anh là bản chuẩn; hướng dẫn tiếng Việt này luôn được đồng bộ với nhánh chính trên GitHub.

Dùng hướng dẫn này khi bạn muốn trợ lý lập trình AI—hoặc một câu lệnh dán nhanh trong OpenCode—kiểm tra điều kiện tiên quyết, cài `hmoc-steward-acp`, cấu hình `opencode.json` và xác minh các Harness một cách an toàn.

## 1. Cách A: Nạp skill cài đặt tự động

Nếu trợ lý của bạn hỗ trợ `SKILL.md`, hãy chép [skills/hmoc-steward-acp-onboarding/SKILL.md](../skills/hmoc-steward-acp-onboarding/SKILL.md) vào thư mục skill cá nhân hoặc của dự án (ví dụ `.opencode/skills/hmoc-steward-acp-onboarding/SKILL.md`). Sau đó hãy yêu cầu trợ lý cài đặt `hmoc-steward-acp`.

## 2. Cách B: Câu lệnh copy-paste cho trợ lý AI

Nếu bạn mở phiên trợ lý mới mà chưa nạp tệp skill, hãy dán nguyên văn prompt sau:

```text
Giúp tôi cài đặt và kiểm tra hmoc-steward-acp (ưu tiên clone nhánh chính từ mã nguồn GitHub, hoặc dùng npm không ghim phiên bản sau khi kiểm tra bản phát hành npm trực tiếp) cho OpenCode V2 bằng đúng các lệnh và cờ đã xác minh:
1. Chạy chẩn đoán và cấu hình bên trong đúng môi trường runtime của máy chủ OpenCode (ví dụ trong WSL khớp với checkout và PATH của máy chủ; không trộn PATH Windows với máy chủ OpenCode trong WSL).
2. Chẩn đoán chỉ đọc trước mà không sửa cấu hình: chạy `node bin/hmoc-steward-acp.mjs --check --project /path/to/repo` trên bản checkout cục bộ (hoặc `npx hmoc-steward-acp --check --project /path/to/repo` nếu dùng npm; bỏ `--project /path/to/repo` cho phạm vi toàn cục) rồi tóm tắt phiên bản OpenCode V2, đường dẫn tệp cấu hình đích đã phân giải và trạng thái năm Harness (`devin`, `antigravity`, `claude-acp`, `cursor` / Grok Build, `github-copilot`) (lưu ý riêng `--check` không chứng minh sự tồn tại của `dist/tui.js` hay trạng thái đăng nhập). Nếu có xung đột tương thích, chạy thêm `node bin/hmoc-steward-acp.mjs --diagnostics --project /path/to/repo` (hoặc `npx hmoc-steward-acp --diagnostics --project /path/to/repo`; bỏ `--project /path/to/repo` cho phạm vi toàn cục) để xuất báo cáo đã ẩn bí mật (hoặc dùng `hmoc_steward_doctor` / `/acp-doctor` khi plugin đã nạp trong OpenCode).
3. Mặc định cài từ mã nguồn GitHub: clone nhánh chính từ `https://github.com/shynlee04/hmoc-steward-acp.git` vào `~/.local/share/hmoc-steward-acp` (hoặc `$env:LOCALAPPDATA\hmoc-steward-acp` trên Windows PowerShell), chạy `bun install --frozen-lockfile` và `bun scripts/build-npm.ts` (yêu cầu `git`, `Bun >= 1.3.0`, `Node.js >= 20`; các tuyến npm Claude ACP / Copilot CLI yêu cầu `Node >= 22`, xem `docs/support.vi.md`), rồi ghi một phạm vi bằng `node bin/hmoc-steward-acp.mjs --spec "$(pwd)"` (toàn cục) hoặc `--spec "$(pwd)" --project /path/to/repo` (dự án; dùng `--spec (Get-Location).Path` trên Windows PowerShell). Nếu clone hoặc build lỗi — hoặc thiếu `dist/tui.js` — hãy dừng lại mà không sửa bất kỳ đăng ký `opencode.json` đang hoạt động nào. Chỉ dùng npm như tùy chọn phụ: trước tiên chạy `npm view hmoc-steward-acp version` (hoặc xem huy hiệu npm trực tiếp) để chắc chắn bản npm không cũ hơn nhánh chính GitHub, rồi mới cài toàn cục (`opencode plugin add hmoc-steward-acp` hoặc `npx hmoc-steward-acp`) hay cài theo dự án vào tệp cấu hình dự án đã phân giải (`opencode.json` hoặc `.opencode/opencode.jsonc` / `.opencode/opencode.json` sẵn có: `npx hmoc-steward-acp --project /path/to/repo`). Không dùng `opencode plugin add github:...` vì trình cài đặt plugin của OpenCode lỗi ở bước chuẩn bị build cho dependency git (`git-dependency`); cũng không dùng `npx github:...` vì npm 12 chặn mặc định với `allow-git=none`.
4. Mã thoát `2` có ba nguyên nhân riêng biệt (xung đột `runtimeVariant`, ghi đè tường minh sai, hoặc thiếu cả năm Harness); chỉ truyền `--force` cho trường hợp thiếu cả năm Harness, chỉ khi tôi xác nhận rõ ràng, và luôn giữ nguyên `--project` khi cấu hình dự án. Thay thế mục `hmoc-steward-acp` cũ thay vì thêm bản trùng, và giữ nguyên bộ chọn tắt plugin sẵn có (`"-hmoc-steward-acp"` / `"-hivemind-steward-oc-devin"`).
5. Tuyệt đối không ghi API key, token hay các khóa đã ngừng hỗ trợ (như khóa bỏ qua quyền hoặc khóa chọn model/thinking) vào `opencode.json`. Bên trong `plugins[].options.harnesses.<id>`, các khóa hoạt động là `bin`, `bridge` (`boolean | "same-provider" | "same-provider-auto"`), và `runtimeVariant` (`"cli" | "language-server"`); khóa cấp cao nhất `granularDenyPolicy` nhận `"explicit-only"` (mặc định) hoặc `"persist-plain-reject"`.
6. Sau khi cấu hình xong, nhắc tôi nạp lại cấu hình OpenCode và mở `/acp-harnesses` (TUI) hoặc Settings > ACP Harnesses (Desktop GUI, yêu cầu OpenCode >= 2.6.0) để kiểm tra đăng nhập và danh sách model (kể cả Auto / Account default trên GitHub Copilot miễn phí), đồng thời xác minh danh tính tài khoản công việc trực tiếp trong CLI nhà cung cấp trước khi gửi mã nguồn nhạy cảm.
```

## 3. Tham chiếu lệnh cài đặt và tùy chọn hợp lệ

Trợ lý chỉ nên sử dụng đúng các lệnh chẩn đoán chỉ đọc, cài đặt từ mã nguồn GitHub, tùy chọn npm không ghim phiên bản và cấu hình loại trừ lẫn nhau giữa toàn cục và dự án dưới đây (xem [Điều kiện tiên quyết và đăng nhập chính thức của năm nhà cung cấp](./support.vi.md#điều-kiện-tiên-quyết-và-đăng-nhập-chính-thức-của-năm-nhà-cung-cấp) để lấy liên kết cài CLI nhà cung cấp và lưu ý `Node >= 22`).

> **Rào chắn môi trường và lỗi build:** Luôn chạy bên trong môi trường runtime của máy chủ OpenCode (ví dụ trong WSL khớp với checkout và `PATH` của máy chủ, không trộn `PATH` Windows với máy chủ WSL). Khi build từ mã nguồn, nếu clone hoặc `bun scripts/build-npm.ts` lỗi — hoặc thiếu `dist/tui.js` — hãy dừng lại mà không sửa bất kỳ đăng ký `opencode.json` đang hoạt động nào. Giữ nguyên các bộ chọn tắt plugin sẵn có (`"-hmoc-steward-acp"` / `"-hivemind-steward-oc-devin"`).

**Cài đặt chính từ mã nguồn GitHub (nhánh chính, luôn cập nhật):**

Chẩn đoán chỉ đọc trên bản checkout sẵn có (không build, không ghi tệp; không chứng minh `dist/tui.js` hay đăng nhập):

```bash
node bin/hmoc-steward-acp.mjs --check --project /path/to/repo        # bỏ --project /path/to/repo cho phạm vi toàn cục
node bin/hmoc-steward-acp.mjs --diagnostics --project /path/to/repo  # bỏ --project /path/to/repo cho phạm vi toàn cục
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
  Ghi trì hoãn đã xác nhận khi thiếu cả năm Harness (chỉ phạm vi toàn cục):
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --force
  ```
- **Phạm vi dự án từ mã nguồn** (ghi vào tệp cấu hình dự án đã phân giải — `opencode.json` hoặc `.opencode/opencode.jsonc` / `.opencode/opencode.json` sẵn có; giữ nguyên `--project` trên mọi lệnh):
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --project /path/to/repo
  ```
  Ghi trì hoãn đã xác nhận khi thiếu cả năm Harness (giữ nguyên `--project`):
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --project /path/to/repo --force
  ```

**Windows PowerShell — clone nhánh chính, build và chọn một phạm vi:**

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
- Phạm vi dự án (PowerShell, giữ nguyên `--project` trên check, diagnostics, ghi cấu hình và `--force` khi thiếu cả năm Harness):
  ```powershell
  node bin/hmoc-steward-acp.mjs --check --project "C:\path\to\repo"
  node bin/hmoc-steward-acp.mjs --spec (Get-Location).Path --project "C:\path\to\repo"
  ```

**Tùy chọn phụ — cài từ npm (không ghim phiên bản, chỉ sau khi kiểm tra phiên bản npm trực tiếp):**

Trước khi dùng npm, hãy kiểm tra huy hiệu npm trực tiếp hoặc chạy `npm view hmoc-steward-acp version` để chắc chắn bản phát hành npm không cũ hơn nhánh chính GitHub. Nếu nhánh chính GitHub đang đi trước npm, hãy dùng cách cài từ mã nguồn ở trên thay vì cài bản npm cũ. Khi bản npm đã ngang hoặc mới hơn nhánh chính, chọn **một** phạm vi:

- **Phạm vi toàn cục:**
  ```bash
  opencode plugin add hmoc-steward-acp
  npx hmoc-steward-acp --check        # OpenCode V2, Harness và tệp cấu hình đích toàn cục
  npx hmoc-steward-acp --diagnostics  # báo cáo chẩn đoán đã ẩn bí mật (thêm --json cho JSON)
  npx hmoc-steward-acp                # kiểm tra điều kiện và ghi cấu hình toàn cục đã phân giải
  ```
  Ghi trì hoãn đã xác nhận khi thiếu cả năm Harness (chỉ phạm vi toàn cục):
  ```bash
  npx hmoc-steward-acp --force
  ```
- **Phạm vi dự án** (ghi vào tệp cấu hình dự án đã phân giải — `opencode.json` hoặc `.opencode/opencode.jsonc` / `.opencode/opencode.json` sẵn có; giữ nguyên `--project` trên mọi lệnh):
  ```bash
  npx hmoc-steward-acp --check --project /path/to/repo        # OpenCode V2, Harness và tệp cấu hình dự án đã phân giải
  npx hmoc-steward-acp --diagnostics --project /path/to/repo  # báo cáo chẩn đoán cho phạm vi dự án đó
  npx hmoc-steward-acp --project /path/to/repo                # ghi cấu hình dự án đã phân giải
  ```
  Ghi trì hoãn đã xác nhận khi thiếu cả năm Harness (giữ nguyên `--project`):
  ```bash
  npx hmoc-steward-acp --project /path/to/repo --force
  ```

> **Không khuyến nghị cài trực tiếp từ GitHub qua trình cài đặt plugin:** `opencode plugin add github:...` không được khuyến nghị vì trình cài đặt plugin của OpenCode lỗi ở bước chuẩn bị build cho dependency git (`git-dependency`), và npm 12 chặn mặc định `npx github:...` (`allow-git=none`). Hãy dùng cách clone nhánh chính và build cục bộ ở trên.

Các cờ hỗ trợ: `--scope global|project`, `--project [dir]`, `--spec <spec>`, `--check`, `--diagnostics [--json]`, `--force`, và `--version`.

Khi cần ghi đè đường dẫn tệp thực thi hoặc chỉnh chế độ cầu nối, chỉ cấu hình các khóa hoạt động trong `opencode.json`:

```jsonc
{
  "plugins": [
    {
      "package": "hmoc-steward-acp",
      "options": {
        "harnesses": {
          "devin": {
            "bin": "devin",
            "bridge": true
          },
          "github-copilot": {
            "runtimeVariant": "cli"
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

- Cài đặt từng bước và lượt ủy quyền đầu tiên: [Hướng dẫn bắt đầu nhanh](./quickstart.vi.md) ([English](./quickstart.md))
- Hành vi hằng ngày, phiên con và tùy chọn: [Hướng dẫn vận hành](./operations.vi.md) ([English](./operations.md))
- Chẩn đoán lỗi và ranh giới an toàn: [Tham chiếu hỗ trợ và an toàn](./support.vi.md) ([English](./support.md))
- Tổng quan và mô hình an toàn: [README](./README.vi.md) · [Security](../SECURITY.md)
