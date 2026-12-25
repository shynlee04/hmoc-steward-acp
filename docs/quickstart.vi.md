# Hướng dẫn bắt đầu nhanh (Quickstart)

> [!NOTE]
> English is canonical ([quickstart.md](./quickstart.md)). Bản tiếng Anh là bản chuẩn; hướng dẫn tiếng Việt này luôn được đồng bộ với nhánh chính trên GitHub.

Hướng dẫn này đưa bạn từ bản cài OpenCode V2 đến lượt chạy đầu tiên với `hmoc-steward-acp`: kiểm tra điều kiện tiên quyết, cài plugin, chọn model dưới `devin`, `antigravity`, `claude-acp`, `cursor`, hoặc `github-copilot-acp`, và giao tác vụ đầu tiên.

## 1. Kiểm tra điều kiện tiên quyết theo từng Harness

Bạn cần OpenCode V2 trên `PATH` (hoặc `~/.opencode/bin/opencode`) trong khoảng `@opencode/plugin` `>=2.1.4 <3` (baseline đã kiểm chứng `2.6.7`; plugin Desktop/Web GUI Psychoscript yêu cầu OpenCode `>= 2.6.0`), cùng `Node.js >= 20` cho trình cài đặt CLI (hoặc `git` và `Bun >= 1.3.0` khi build từ mã nguồn GitHub; các tuyến npm của Claude Agent ACP và GitHub Copilot CLI yêu cầu `Node >= 22`). OpenCode V1 không thể nạp plugin này. Chạy `npx hmoc-steward-acp --check --project /path/to/repo` (hoặc `--check` cho phạm vi toàn cục; trên bản checkout cục bộ dùng `node bin/hmoc-steward-acp.mjs --check --project /path/to/repo`) để kiểm tra OpenCode V2, các tệp thực thi Harness và đường dẫn tệp cấu hình đích đã phân giải mà không ghi tệp, hoặc `npx hmoc-steward-acp --diagnostics --project /path/to/repo` (hoặc `--diagnostics` cho phạm vi toàn cục; `node bin/hmoc-steward-acp.mjs --diagnostics --project /path/to/repo` từ bản checkout cục bộ) để xem báo cáo môi trường đã ẩn bí mật. Riêng `--check` không chứng minh sự tồn tại của `dist/tui.js` hay trạng thái đăng nhập nhà cung cấp.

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

**Cách chính — clone nhánh chính từ GitHub và build `dist/tui.js` bằng Bun (luôn cập nhật, không ghim phiên bản chưa phát hành):**

```bash
git clone --depth 1 https://github.com/shynlee04/hmoc-steward-acp.git ~/.local/share/hmoc-steward-acp
cd ~/.local/share/hmoc-steward-acp
bun install --frozen-lockfile
bun scripts/build-npm.ts
```

Trên Windows PowerShell, clone vào `$env:LOCALAPPDATA\hmoc-steward-acp`, build `dist/tui.js`, và chọn **một** phạm vi với `--spec (Get-Location).Path` (toàn cục) hoặc `--spec (Get-Location).Path --project "C:\path\to\repo"` (dự án).

Chẩn đoán chỉ đọc trước trên bản checkout:

```bash
node bin/hmoc-steward-acp.mjs --check --project /path/to/repo        # kiểm tra chỉ đọc + tệp cấu hình dự án đã phân giải
node bin/hmoc-steward-acp.mjs --diagnostics --project /path/to/repo  # báo cáo chẩn đoán cho phạm vi dự án đó
```

Sau đó ghi **một** phạm vi từ bản checkout đã clone (không chạy cả hai trừ khi bạn muốn ghi cả hai tệp):

- Phạm vi toàn cục từ mã nguồn:
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)"
  ```
- Phạm vi dự án từ mã nguồn (giữ nguyên `--project`):
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --project /path/to/repo
  ```
  Ghi trì hoãn đã xác nhận khi thiếu cả năm Harness (giữ nguyên `--project`):
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --project /path/to/repo --force
  ```

**Tùy chọn phụ — cài từ npm (không ghim phiên bản, chỉ sau khi kiểm tra phiên bản npm trực tiếp):**

Trước khi dùng npm, hãy kiểm tra huy hiệu npm trực tiếp ở README hoặc chạy `npm view hmoc-steward-acp version` để chắc chắn bản phát hành npm không cũ hơn nhánh chính GitHub. Nếu nhánh chính GitHub đang đi trước npm, hãy dùng cách clone mã nguồn ở trên thay vì cài bản npm cũ. Khi bản npm đã ngang hoặc mới hơn nhánh chính, bạn có thể cài toàn cục từ npm qua OpenCode:

```bash
opencode plugin add hmoc-steward-acp
```

Hoặc chạy `npx hmoc-steward-acp` và chọn **một** phạm vi loại trừ lẫn nhau để ghi cấu hình (không chạy cả hai trừ khi bạn muốn ghi cả hai tệp):

- **Phạm vi toàn cục** — ghi vào tệp OpenCode toàn cục đã phân giải (`OPENCODE_CONFIG_DIR` nếu được đặt; nếu không thì thư mục XDG chính `$XDG_CONFIG_HOME/opencode/opencode.json` hoặc `~/.config/opencode/opencode.json`, trên Windows chỉ dự phòng về `%APPDATA%\opencode` khi thư mục XDG chính không tồn tại và `%APPDATA%\opencode` đã tồn tại):
  ```bash
  npx hmoc-steward-acp --check        # kiểm tra chỉ đọc + tệp cấu hình toàn cục đã phân giải
  npx hmoc-steward-acp --diagnostics  # báo cáo đã ẩn bí mật (thêm --json cho đầu ra máy đọc)
  npx hmoc-steward-acp                # ghi cấu hình toàn cục
  ```
  Ghi trì hoãn đã xác nhận khi thiếu cả năm Harness (chỉ phạm vi toàn cục):
  ```bash
  npx hmoc-steward-acp --force
  ```
- **Phạm vi dự án** — ghi vào tệp cấu hình dự án đã phân giải (`opencode.json` hoặc `.opencode/opencode.jsonc` / `.opencode/opencode.json` sẵn có); giữ nguyên `--project` trên mọi lệnh theo dự án:
  ```bash
  npx hmoc-steward-acp --check --project /path/to/repo        # kiểm tra chỉ đọc + tệp cấu hình dự án đã phân giải
  npx hmoc-steward-acp --diagnostics --project /path/to/repo  # báo cáo chẩn đoán cho phạm vi dự án đó
  npx hmoc-steward-acp --project /path/to/repo                # ghi cấu hình dự án đã phân giải
  ```
  Ghi trì hoãn đã xác nhận khi thiếu cả năm Harness (giữ nguyên `--project`):
  ```bash
  npx hmoc-steward-acp --project /path/to/repo --force
  ```

> **Không khuyến nghị cài trực tiếp từ GitHub qua trình cài đặt plugin:** `opencode plugin add github:...` không được khuyến nghị vì trình cài đặt plugin của OpenCode lỗi ở bước chuẩn bị build cho dependency git (`git-dependency`), và npm 12 chặn mặc định `npx github:...` (`allow-git=none`). Hãy dùng cách clone nhánh chính và build cục bộ ở trên.

Để cài thủ công cho riêng một dự án, thêm `"hmoc-steward-acp"` (hoặc đường dẫn tuyệt đối tới bản checkout đã build) vào mảng `plugins` trong tệp cấu hình dự án đã phân giải (`opencode.json` hoặc `.opencode/opencode.jsonc` / `.opencode/opencode.json` sẵn có). Giữ nguyên các plugin sẵn có, giữ nguyên mọi bộ chọn tắt plugin (`"-hmoc-steward-acp"` / `"-hivemind-steward-oc-devin"`), và thay thế mục `hmoc-steward-acp` cũ khi nâng cấp thay vì thêm bản trùng.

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

## 6. Cấu hình tùy chọn Harness

Khi tệp thực thi nằm ngoài `PATH`, hoặc khi bạn muốn chỉnh cầu nối callback hay biến thể runtime của Copilot, cấu hình tùy chọn trong `opencode.json`:

```jsonc
{
  "plugins": [
    {
      "package": "hmoc-steward-acp",
      "options": {
        "harnesses": {
          "antigravity": {
            "bin": "/opt/antigravity-acp/agy_acp_server.par",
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

- `harnesses.<id>.bin` đặt đường dẫn hoặc tên lệnh thực thi tường minh.
- `harnesses.<id>.bridge` nhận `boolean | "same-provider" | "same-provider-auto"` (mặc định `true`, cho phép gọi ngược `subagent` xuyên provider).
- `harnesses.<id>.runtimeVariant` chọn `"cli"` hoặc `"language-server"` cho `github-copilot`.
- Khóa cấp cao nhất `granularDenyPolicy` nhận `"explicit-only"` (mặc định: không tự lưu khi từ chối thường) hoặc `"persist-plain-reject"`. Chỉnh sửa mới trên giao diện `/acp-harnesses` hoặc Desktop Settings giữ hiệu lực theo từng trường cho đến khi tùy chọn khai báo tương ứng trong `opencode.json(c)` thay đổi; khi tùy chọn khai báo đó thay đổi, giá trị khai báo mới tự động chiếm ưu tiên.

Bạn cũng có thể kiểm tra và chỉnh đường dẫn, tài khoản và biến môi trường trực quan qua `/acp-harnesses` trong TUI hoặc **Settings** > **ACP Harnesses** trong Desktop GUI (yêu cầu OpenCode `>= 2.6.0`). Bên trong `harnesses.<id>`, các khóa hoạt động là `bin`, `bridge` và `runtimeVariant`; `harnesses.claude` (ánh xạ sang `harnesses["claude-acp"]`), `harnesses["grok-build"]` và `harnesses.grok` (ánh xạ sang `harnesses.cursor`) phát cảnh báo ngừng khuyến nghị và ánh xạ về ID chuẩn, `models` và khóa mới chưa ngừng hỗ trợ chỉ ghi cảnh báo rồi bỏ qua, còn các khóa có dạng thông tin xác thực đã biết cùng các khóa đã ngừng hỗ trợ (như khóa bỏ qua quyền hoặc khóa chọn model/thinking) đều làm từ chối nạp plugin kèm tên khóa.

## 7. Tài liệu liên quan

- Hành vi hằng ngày, phiên con, compaction và quyền: [Hướng dẫn vận hành](./operations.vi.md) ([English](./operations.md))
- Chẩn đoán lỗi, xác thực, khôi phục và giới hạn nền tảng: [Tham chiếu hỗ trợ và an toàn](./support.vi.md) ([English](./support.md))
- Quy trình cài đặt nhờ trợ lý AI: [Hướng dẫn cài đặt nhờ trợ lý AI](./agent-install.vi.md) ([English](./agent-install.md))
- Tổng quan và mô hình an toàn: [README](./README.vi.md) · [Changelog](../CHANGELOG.md) · [Security](../SECURITY.md)
