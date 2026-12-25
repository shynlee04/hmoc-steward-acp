# Hướng dẫn bắt đầu nhanh (Quickstart)

> [!NOTE]
> English is canonical ([quickstart.md](./quickstart.md)). Bản tiếng Anh là bản chuẩn; hướng dẫn tiếng Việt này luôn được đồng bộ với nhánh chính trên GitHub.

Hướng dẫn này đưa bạn từ bản cài OpenCode V2 đến lượt chạy đầu tiên với `hmoc-steward-acp`: kiểm tra điều kiện tiên quyết, cài plugin chỉ với một lệnh, chọn model dưới `devin`, `antigravity`, `claude-acp`, `cursor`, hoặc `github-copilot-acp`, giao tác vụ đầu tiên và tùy chỉnh cấu hình dễ dàng.

## 1. Kiểm tra điều kiện tiên quyết theo từng Harness

Bạn cần OpenCode V2 trên `PATH` (hoặc `~/.opencode/bin/opencode`) trong khoảng `@opencode/plugin` `>=2.1.4 <3` (baseline đã kiểm chứng `2.6.7`; plugin Desktop/Web GUI Psychoscript yêu cầu OpenCode `>= 2.6.0`), cùng `Node.js >= 20` cho trình cài đặt CLI (hoặc `git` và `Bun >= 1.3.0` khi build từ mã nguồn GitHub; các tuyến npm của Claude Agent ACP và GitHub Copilot CLI yêu cầu `Node >= 22`). OpenCode V1 không thể nạp plugin này. Nếu đã có bản checkout cục bộ, chạy `node bin/hmoc-steward-acp.mjs --check --project /path/to/repo` (hoặc `--check` cho phạm vi toàn cục) để kiểm tra OpenCode V2, các tệp thực thi Harness và đường dẫn tệp cấu hình đích đã phân giải mà không ghi tệp, hoặc `node bin/hmoc-steward-acp.mjs --diagnostics --project /path/to/repo` (hoặc `--diagnostics` cho phạm vi toàn cục) để xem báo cáo môi trường đã ẩn bí mật. Riêng `--check` không chứng minh sự tồn tại của `dist/tui.js` hay trạng thái đăng nhập nhà cung cấp.

Bạn có thể sử dụng bất kỳ tập con nào trong năm Harness hoạt động trên macOS, Linux, WSL và Windows. Xem [Điều kiện tiên quyết và đăng nhập chính thức của năm nhà cung cấp](./support.vi.md#điều-kiện-tiên-quyết-và-đăng-nhập-chính-thức-của-năm-nhà-cung-cấp) để lấy liên kết cài đặt chính thức, yêu cầu `Node >= 22` và lưu ý xác minh danh tính tài khoản. Khám phá khởi động không tự tải runner; dự phòng `npx` ghim phiên bản chỉ chạy theo yêu cầu.

| Harness | Provider OpenCode | Thứ tự phân giải cục bộ (dự phòng `npx` tách riêng) | Đăng nhập |
|---|---|---|---|
| **Devin** | `devin` | `harnesses.devin.bin`, `DEVIN_BIN`, rồi `devin` trên `PATH` hoặc vị trí cài chuẩn (`devin acp`) | `devin auth login` hoặc `WINDSURF_API_KEY` theo Harness |
| **Antigravity** | `antigravity` | `AGY_ACP_BIN`, `harnesses.antigravity.bin`, `agy` trên `PATH` hoặc vị trí chuẩn (`agy acp`), rồi bản dự phòng `agy_acp_server.par` (macOS) hoặc `agy_acp_server.exe` (Windows) `1.4.3` đã kiểm chứng khi thiếu `agy` (trên Linux không tự dự phòng bản quản lý; hãy cài `agy` hoặc đặt `AGY_ACP_BIN` / `harnesses.antigravity.bin`) | `agy acp --login`, `/connect`, ACP `authenticate`, hoặc `GEMINI_API_KEY` |
| **Claude Agent ACP** | `claude-acp` | `CLAUDE_ACP_BIN` / `CLAUDE_CODE_ACP`, `harnesses["claude-acp"].bin`, `claude-agent-acp` cục bộ trên `PATH` hoặc `~/.local/bin/claude-agent-acp` (dự phòng theo yêu cầu: `npx -y @agentclientprotocol/claude-agent-acp@0.118.1`, `Node >= 22`) | `claude auth login` hoặc `ANTHROPIC_API_KEY` theo Harness |
| **Cursor / Grok Build** | `cursor` | `CURSOR_AGENT_BIN` / `GROK_AGENT_BIN`, `harnesses.cursor.bin` (alias `harnesses["grok-build"]` / `harnesses.grok`), rồi `cursor-agent`, `agent`, `grok`, hoặc `~/.grok/bin/agent-host` cục bộ (`2026.12.10` / Grok Build `2.x`, không tự tải gói chưa kiểm chứng) | `grok login`, `cursor-agent login`, hoặc `XAI_API_KEY` / `CURSOR_API_KEY` theo Harness |
| **GitHub Copilot** | `github-copilot-acp` | `COPILOT_ACP_BIN`, `harnesses["github-copilot"].bin`, rồi `copilot --acp` / `copilot-language-server --acp` cục bộ (dự phòng theo yêu cầu: `npx -y @github/copilot@1.0.129 --acp` với `Node >= 22`, hoặc `@github/copilot-language-server@1.582.0` với `runtimeVariant: "language-server"`) | `copilot login`, GitHub Copilot OAuth, hoặc `COPILOT_GITHUB_TOKEN` / `GITHUB_TOKEN` theo Harness |

Ba quy tắc phân giải tệp thực thi:

- Bạn không cần cài cả năm CLI; chỉ cài một Harness (ví dụ riêng Antigravity) vẫn chạy bình thường.
- Trên macOS và Windows, `agy acp` luôn được ưu tiên hơn bản dự phòng `1.4.3` `agy_acp_server.{par,exe}` khi có `agy`.
- Ghi đè tường minh phải trỏ tới tệp thực thi hợp lệ; nếu không phân giải được, plugin dừng với thông báo lỗi rõ ràng thay vì tự chuyển sang ứng viên khác.

> **Chọn nhanh `google-ai-plan` tích hợp và `antigravity/*` của Steward:** Nếu bạn có gói Google AI Ultra hợp lệ, chỉ cần model Gemini và chấp nhận [Unpaid Services Terms](https://ai.google.dev/gemini-api/terms#unpaid-services) của Google, bạn có thể dùng trực tiếp provider thử nghiệm `google-ai-plan` tích hợp trong OpenCode mà không cần cài plugin (xem [OpenCode Providers](https://opencode.ai/docs/providers/#google)). Cài `antigravity/*` của Steward khi bạn muốn chạy qua Antigravity CLI hoặc máy chủ ACP cục bộ và dùng danh mục model mà máy chủ đó quảng bá; tài khoản cá nhân của Antigravity CLI cho phép thu thập dữ liệu Interactions trừ khi bạn tắt trong cài đặt, còn điều khoản doanh nghiệp, Workspace và GCP áp dụng riêng. Xem bảng so sánh đầy đủ và tài liệu gốc tại [Google AI Ultra và Antigravity](./support.vi.md#google-ai-ultra-và-antigravity).

## 2. Cài đặt hmoc-steward-acp

Trước khi ghi cấu hình:

- **Môi trường WSL / máy chủ OpenCode:** Luôn chẩn đoán và cấu hình bên trong đúng môi trường runtime của máy chủ OpenCode (ví dụ trong WSL khớp với checkout và `PATH` của máy chủ, không trộn `PATH` Windows với máy chủ OpenCode trong WSL).
- **Khôi phục khi ngoại tuyến hoặc build dở dang:** Khi cài từ mã nguồn, nếu bước clone, `bun install --frozen-lockfile`, hoặc `bun scripts/build-npm.ts` lỗi — hoặc thiếu `dist/tui.js` — hãy dừng lại mà không sửa bất kỳ đăng ký `opencode.json` đang hoạt động nào.
- **Giữ nguyên bộ chọn tắt plugin:** Giữ nguyên các bộ chọn tắt sẵn có (`"-hmoc-steward-acp"` hoặc `"-hivemind-steward-oc-devin"`) trừ khi bạn chủ định bật lại plugin.

### Cài 1 lệnh từ GitHub (khuyên dùng)

Chọn **một** phạm vi loại trừ lẫn nhau (không chạy cả hai trừ khi bạn muốn ghi cả hai tệp):

- **macOS / Linux / WSL — phạm vi toàn cục** (ghi `OPENCODE_CONFIG_DIR` nếu đặt; nếu không thì XDG `$XDG_CONFIG_HOME/opencode/opencode.json` hoặc `~/.config/opencode/opencode.json`):
  ```bash
  curl -fsSL https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.sh | bash
  ```
- **macOS / Linux / WSL — phạm vi dự án** (ghi tệp cấu hình dự án đã phân giải — `opencode.json` hoặc `.opencode/opencode.jsonc` / `.opencode/opencode.json` sẵn có):
  ```bash
  curl -fsSL https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.sh | bash -s -- --project /path/to/repo
  ```
- **Windows PowerShell — phạm vi toàn cục** (dùng thư mục XDG chính, chỉ dự phòng về `%APPDATA%\opencode` khi thư mục XDG chính không tồn tại và `%APPDATA%\opencode` đã tồn tại):
  ```powershell
  irm https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.ps1 | iex
  ```
- **Windows PowerShell — phạm vi dự án:**
  ```powershell
  $env:HMOC_PROJECT_DIR="C:\path\to\repo"; irm https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.ps1 | iex
  ```

Script cài nhanh ([install.sh](https://github.com/shynlee04/hmoc-steward-acp/blob/main/scripts/install.sh) / [install.ps1](https://github.com/shynlee04/hmoc-steward-acp/blob/main/scripts/install.ps1)) tự clone hoặc cập nhật nhánh `main` (shallow) vào `~/.local/share/hmoc-steward-acp` (`$env:LOCALAPPDATA\hmoc-steward-acp` trên Windows), cài dependency cố định, build `dist/tui.js`, dừng mà không sửa `opencode.json` nếu lỗi hoặc thư mục bẩn, rồi ghi cấu hình OpenCode sạch sẽ.

### Clone và build thủ công (kiểm soát từng bước)

```bash
git clone --depth 1 https://github.com/shynlee04/hmoc-steward-acp.git ~/.local/share/hmoc-steward-acp
cd ~/.local/share/hmoc-steward-acp
bun install --frozen-lockfile
bun scripts/build-npm.ts
```

Sau đó chọn **một** phạm vi từ thư mục đã clone (trên Windows PowerShell, clone vào `$env:LOCALAPPDATA\hmoc-steward-acp` và dùng `--spec (Get-Location).Path`):

- **Phạm vi toàn cục:**
  ```bash
  node bin/hmoc-steward-acp.mjs --check          # kiểm tra chỉ đọc + tệp cấu hình toàn cục đã phân giải
  node bin/hmoc-steward-acp.mjs --diagnostics    # báo cáo đã ẩn bí mật (thêm --json cho đầu ra máy đọc)
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)"  # ghi cấu hình toàn cục
  ```
  Ghi trì hoãn đã xác nhận khi thiếu cả năm Harness (chỉ phạm vi toàn cục):
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --force
  ```
- **Phạm vi dự án** (giữ nguyên `--project` trên mọi lệnh theo dự án):
  ```bash
  node bin/hmoc-steward-acp.mjs --check --project /path/to/repo          # kiểm tra chỉ đọc + tệp cấu hình dự án đã phân giải
  node bin/hmoc-steward-acp.mjs --diagnostics --project /path/to/repo    # báo cáo chẩn đoán cho phạm vi dự án đó
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --project /path/to/repo  # ghi cấu hình dự án đã phân giải
  ```
  Ghi trì hoãn đã xác nhận khi thiếu cả năm Harness (giữ nguyên `--project`):
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --project /path/to/repo --force
  ```

### Tùy chọn phụ — cài từ npm (kiểm tra phiên bản npm trực tiếp trước)

Trước khi dùng npm, chạy `npm view hmoc-steward-acp version` để chắc chắn bản npm đã cập nhật trước khi dùng lệnh npm không ghim phiên bản (`opencode plugin add github:...` lỗi ở bước chuẩn bị build dependency git, còn npm 12 chặn mặc định `npx github:...` với `allow-git=none`):

```bash
npm view hmoc-steward-acp version
opencode plugin add hmoc-steward-acp
```

- Phạm vi toàn cục từ npm (`npx hmoc-steward-acp`):
  ```bash
  npx hmoc-steward-acp --check
  npx hmoc-steward-acp --diagnostics
  npx hmoc-steward-acp
  ```
- Phạm vi dự án từ npm (giữ nguyên `--project`):
  ```bash
  npx hmoc-steward-acp --check --project /path/to/repo
  npx hmoc-steward-acp --diagnostics --project /path/to/repo
  npx hmoc-steward-acp --project /path/to/repo
  ```

Để cài thủ công cho riêng một dự án, thêm đường dẫn tuyệt đối tới bản checkout đã build (ví dụ `"/path/to/hmoc-steward-acp"`, hoặc `"hmoc-steward-acp"` sau khi xác minh phiên bản npm trực tiếp) vào mảng `plugins` trong tệp cấu hình dự án đã phân giải (`opencode.json` hoặc `.opencode/opencode.jsonc` / `.opencode/opencode.json` sẵn có). Giữ nguyên các plugin sẵn có, giữ nguyên mọi bộ chọn tắt plugin (`"-hmoc-steward-acp"` / `"-hivemind-steward-oc-devin"`), và thay thế mục `hmoc-steward-acp` cũ thay vì thêm bản trùng.

## 3. Chạy thử lần đầu với model miễn phí opencode/big-pickle

Nếu bạn chưa kết nối nhà cung cấp model trả phí, bạn có thể dùng model miễn phí không cần đăng nhập (`opencode/big-pickle`) cho phiên OpenCode chính trong lúc giao các lượt con cho model Harness.

> [!IMPORTANT]
> **Lưu ý quyền riêng tư cho điểm cuối miễn phí `opencode/big-pickle`:** Nội dung prompt, ngữ cảnh tệp và phản hồi gửi qua `opencode/big-pickle` có thể được nhà cung cấp ghi nhật ký và lưu giữ để đánh giá hoặc huấn luyện model. Tuyệt đối **không** gửi mã nguồn bí mật, tài sản độc quyền, dữ liệu nhạy cảm của khách hàng hoặc thông tin xác thực khi đang dùng `opencode/big-pickle`. Hãy chuyển model của OpenCode host sang nhà cung cấp riêng tư hoặc gói doanh nghiệp trước khi làm việc với kho mã nhạy cảm.

## 4. Chọn model của Harness

Khi nạp plugin và trước lượt prompt đầu tiên, `hmoc-steward-acp` chạy phép dò danh mục khởi động có giới hạn cho từng Harness đã đăng nhập: mở một `session/new`, gửi không khung `session/prompt` nào, không chạy tác vụ và chỉ công bố các model cùng biến thể effort mà máy chủ thực sự quảng bá.

1. Mở model picker trong OpenCode TUI hoặc Desktop GUI.
2. Chọn `devin`, `antigravity`, `claude-acp`, `cursor`, hoặc `github-copilot-acp`, rồi chọn một model bên dưới (ví dụ `devin/swe-2-high`, `antigravity/<model>`, `claude-acp/<model>`, `cursor/<model>`, hoặc `github-copilot-acp/<model>`).
3. Khi model quảng bá biến thể effort, chọn biến thể phù hợp như `devin/swe-2-high#max`.
4. Khi chưa có danh mục lưu đệm, chọn `nd-delegate` (**Foreign-default route**; khi đã khám phá được model cụ thể, `nd-delegate` được đánh dấu ngừng khuyến nghị khỏi picker nhưng vẫn phân giải được khi chỉ định trực tiếp). Với các tài khoản đã xác thực không liệt kê model cụ thể như GitHub Copilot miễn phí `1.0.129`, `nd-delegate` giữ hoạt động với nhãn **Auto / Account default**.

Đặt `HMOC_STEWARD_STARTUP_DISCOVERY=off` để bỏ qua phép dò khởi động cho một tiến trình.

## 5. Giao tác vụ đầu tiên

Yêu cầu agent OpenCode gọi công cụ `subagent` tích hợp với role agent của Harness:

```text
Gọi subagent với agent "devin-delegate", description "Kiểm tra logic thử lại",
và prompt "Kiểm tra các trường hợp biên xử lý lỗi trong src/acp.ts". Chạy ở
foreground và tóm tắt những gì tìm được.
```

- Phiên con chạy trong một phiên Devin ACP thật trong khi OpenCode hiển thị hội thoại, phần công cụ, diff và thẻ quyền.
- Khi Harness hoặc một agent con nội bộ của nó yêu cầu phê duyệt, OpenCode hiển thị thẻ duyệt quyền ngay trên cây phiên của bạn; chọn **Allow always** cho lệnh shell đơn sạch hoặc origin web sẽ lưu quyền theo dự án trong OpenCode.
- Truyền `background: true` để tiếp tục làm việc ở phiên cha; OpenCode thông báo cho bạn khi phiên con hoàn tất.
- Truyền lại `sessionID` đã trả để nối tiếp đúng cuộc hội thoại con đó qua `session/load` khi Harness hỗ trợ.
- Dùng `"antigravity-delegate"`, `"claude-acp-delegate"`, `"cursor-delegate"`, hoặc `"github-copilot-delegate"` cho các Harness khác, kèm `model: "<provider>/<model>[#<variant>]"` nếu muốn ghim model cụ thể.

Hủy lượt đang chạy gửi `session/cancel` tới phiên ngoại lai và chờ tất toán. Công cụ `subagent` tích hợp vẫn hoạt động bình thường cho mọi agent OpenCode tiêu chuẩn.

## 6. Cấu hình dễ dàng và toàn bộ tùy chọn

Chọn một trong ba cách sau để tùy chỉnh đường dẫn tệp thực thi, cầu nối callback, biến thể runtime của Copilot hoặc chính sách lưu deny.

### Cách A — Trình cấu hình CLI có hướng dẫn (terminal tương tác)

Chạy `--configure` trong terminal tương tác để chọn preset sẵn hoặc đi từng bước tùy chỉnh. Công cụ hiển thị bản xem trước thay đổi trước khi lưu, giữ nguyên chú thích JSONC và bộ chọn tắt plugin (`"-hmoc-steward-acp"` / `"-hivemind-steward-oc-devin"`), không ghi bí mật và tự đóng an toàn trong môi trường non-TTY/CI để script không bị treo.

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
- **OpenCode Desktop GUI:** Mở **Settings** > **ACP Harnesses** (yêu cầu OpenCode `>= 2.6.0`).

Chỉnh sửa mới trên giao diện `/acp-harnesses` hoặc Desktop Settings giữ hiệu lực theo từng trường cho đến khi tùy chọn khai báo tương ứng trong `opencode.json(c)` thay đổi; khi tùy chọn khai báo đó thay đổi, giá trị khai báo mới tự động chiếm ưu tiên.

### Cách C — Mẫu `opencode.json` chép-dán nhanh

**1. Mặc định không cần cấu hình** (tự khám phá Harness đã cài, cầu nối `subagent` xuyên provider `true`, `granularDenyPolicy: "explicit-only"`):

```jsonc
{
  "plugins": [
    // Thay bằng đường dẫn tuyệt đối tới bản checkout đã build khi cài từ GitHub,
    // hoặc giữ "hmoc-steward-acp" sau khi xác minh phiên bản npm trực tiếp.
    "hmoc-steward-acp"
  ]
}
```

**2. Cô lập nghiêm ngặt cùng provider** (`bridge: "same-provider"` hoặc `"same-provider-auto"`):

```jsonc
{
  "plugins": [
    {
      "package": "hmoc-steward-acp",
      "options": {
        "harnesses": {
          "devin": { "bridge": "same-provider" },
          "antigravity": { "bridge": "same-provider" },
          "claude-acp": { "bridge": "same-provider" },
          "cursor": { "bridge": "same-provider" },
          "github-copilot": { "bridge": "same-provider-auto" }
        }
      }
    }
  ]
}
```

**3. Đường dẫn binary tùy chỉnh, biến thể Copilot language-server và lưu deny thường:**

```jsonc
{
  "plugins": [
    {
      "package": "hmoc-steward-acp",
      "options": {
        "granularDenyPolicy": "persist-plain-reject",
        "harnesses": {
          "antigravity": {
            "bin": "/opt/antigravity-acp/agy_acp_server.par",
            "bridge": true
          },
          "github-copilot": {
            "runtimeVariant": "language-server"
          }
        }
      }
    }
  ]
}
```

**4. Tắt riêng cho từng dự án** (tắt Steward trong một kho mã mà không chạm cấu hình toàn cục):

```json
{ "plugins": ["-hmoc-steward-acp"] }
```

### Bảng tham chiếu đầy đủ tùy chọn và cờ cài đặt

| Tùy chọn / Cờ | Giá trị hợp lệ | Mặc định | Tác dụng |
|---|---|---|---|
| `harnesses.<id>.bin` | Đường dẫn hoặc tên lệnh thực thi | Tự phát hiện | Ghi đè tường minh; báo lỗi ngay nếu không phân giải được. |
| `harnesses.<id>.bridge` | `true` \| `false` \| `"same-provider"` \| `"same-provider-auto"` | `true` | Điều khiển gọi ngược `opencode_subagent` (`true`: xuyên provider; `"same-provider"` / `"same-provider-auto"`: cùng provider + provider gốc OpenCode + `"self"`; `false`: tắt). |
| `harnesses["github-copilot"].runtimeVariant` | `"cli"` \| `"language-server"` | `"cli"` | Chọn Copilot CLI ACP hoặc Copilot Language Server ACP. |
| `granularDenyPolicy` | `"explicit-only"` \| `"persist-plain-reject"` | `"explicit-only"` | Quyết định có lưu từ chối quyền thường theo dự án và tài khoản hay không. |
| `HMOC_STEWARD_STARTUP_DISCOVERY` | `"off"` (biến môi trường) | Không đặt (bật) | Bỏ qua phép dò khởi động cho một tiến trình OpenCode. |
| `--scope` / `--project [dir]` | `global` \| `project` / thư mục tùy chọn | `global` | Chọn cấu hình toàn cục hay cấu hình dự án đã phân giải (`opencode.json` hoặc `.opencode/opencode.jsonc` / `.opencode/opencode.json`). |
| `--spec <spec>` | Đường dẫn hoặc tên gói | `"hmoc-steward-acp"` | Giá trị gói ghi vào `plugins`. |
| `--configure` | Cờ (chỉ TTY) | Tắt | Trình cấu hình CLI tương tác có hướng dẫn; đóng an toàn trong non-TTY/CI. |
| `--check` / `--diagnostics [--json]` | Cờ (chỉ đọc) | Tắt | Kiểm tra host/Harness hoặc xuất báo cáo tương thích đã ẩn bí mật mà không sửa tệp. |
| `--force` / `--version` | Cờ | Tắt | `--force` chỉ ghi trì hoãn khi thiếu cả năm Harness; `--version` in phiên bản CLI. |

Bên trong `harnesses.<id>`, các khóa hoạt động là `bin`, `bridge` và `runtimeVariant`; `harnesses.claude` (ánh xạ sang `harnesses["claude-acp"]`), `harnesses["grok-build"]` và `harnesses.grok` (ánh xạ sang `harnesses.cursor`) phát cảnh báo ngừng khuyến nghị và ánh xạ về ID chuẩn, `models` và khóa mới chưa ngừng hỗ trợ chỉ ghi cảnh báo rồi bỏ qua, còn các khóa có dạng thông tin xác thực đã biết cùng các khóa đã ngừng hỗ trợ (như khóa bỏ qua quyền hoặc khóa chọn model/thinking) đều làm từ chối nạp plugin kèm tên khóa.

## 7. Tài liệu liên quan

- Hành vi hằng ngày, phiên con, compaction và quyền: [Hướng dẫn vận hành](./operations.vi.md) ([English](./operations.md))
- Chẩn đoán lỗi, xác thực, khôi phục và giới hạn nền tảng: [Tham chiếu hỗ trợ và an toàn](./support.vi.md) ([English](./support.md))
- Quy trình cài đặt nhờ trợ lý AI: [Hướng dẫn cài đặt nhờ trợ lý AI](./agent-install.vi.md) ([English](./agent-install.md))
- Tổng quan và mô hình an toàn: [README](./README.vi.md) · [Changelog](../CHANGELOG.md) · [Security](../SECURITY.md)
