<div align="center">

# hmoc-steward-acp

**Chạy Devin, Antigravity, Claude Agent ACP, Cursor / Grok Build và GitHub Copilot như các provider hạng nhất trong OpenCode V2.**

<p><a href="../README.md">English</a> · <strong>Tiếng Việt</strong></p>
<p><a href="https://github.com/shynlee04/hmoc-steward-acp/tree/v0.9.0"><img src="https://img.shields.io/badge/GitHub-v0.9.0-181717?style=for-the-badge&logo=github&logoColor=white" alt="Phiên bản GitHub v0.9.0" /></a> <a href="../LICENSE"><img src="https://img.shields.io/badge/license-MIT-2563EB?style=for-the-badge" alt="Giấy phép MIT" /></a> <a href="https://opencode.ai"><img src="https://img.shields.io/badge/OpenCode_V2-%3E%3D2.1.4_%3C3-111827?style=for-the-badge" alt="Tương thích OpenCode V2" /></a> <a href="https://www.youtube.com/@Elecosys"><img src="https://img.shields.io/badge/YouTube-%40Elecosys-FF0000?style=for-the-badge&logo=youtube&logoColor=white" alt="Kênh YouTube @Elecosys" /></a> <a href="https://ko-fi.com/shynlee04"><img src="https://img.shields.io/badge/Ko--fi-Support-FF5E5B?style=for-the-badge&logo=ko-fi&logoColor=white" alt="Ủng hộ qua Ko-fi" /></a> <a href="https://buymeacoffee.com/shynlee04l"><img src="https://img.shields.io/badge/Buy_Me_a_Coffee-Donate-FFDD00?style=for-the-badge&logo=buy-me-a-coffee&logoColor=black" alt="Ủng hộ qua Buy Me a Coffee" /></a></p>
</div>

> [!NOTE]
> English is canonical ([README.md](../README.md)). Bản tiếng Anh là bản chuẩn; bản tiếng Việt này được đồng bộ đầy đủ với phiên bản `0.9.0`.

`hmoc-steward-acp` biến năm agent hỗ trợ ACP — **Devin**, **Antigravity**, **Claude Agent ACP**, **Cursor / Grok Build** và **GitHub Copilot** — thành các provider gốc trong OpenCode V2. Bạn chọn model của từng Harness trực tiếp trong OpenCode hoặc giao việc cho các phiên con, trong khi OpenCode quản lý toàn bộ lịch sử hội thoại, diff, kết quả công cụ và thẻ duyệt quyền theo dự án tại một nơi. Tài liệu cho `0.9.0`.

## Cài đặt nhanh

Clone thẻ `v0.9.0` từ GitHub, build tệp TUI bằng Bun và cấu hình OpenCode toàn cục:

```bash
git clone --depth 1 --branch v0.9.0 https://github.com/shynlee04/hmoc-steward-acp.git ~/.local/share/hmoc-steward-acp
cd ~/.local/share/hmoc-steward-acp
bun install --frozen-lockfile
bun scripts/build-npm.ts
node bin/hmoc-steward-acp.mjs --spec "$(pwd)"
```

Trên Windows PowerShell, clone vào `$env:LOCALAPPDATA\hmoc-steward-acp` và truyền `--spec (Get-Location).Path`.

Từ thư mục vừa clone, bạn cũng có thể kiểm tra điều kiện tiên quyết, xuất báo cáo chẩn đoán đã ẩn bí mật hoặc cấu hình riêng cho một dự án:

```bash
node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --project /path/to/repo  # ghi vào <repo>/opencode.json
node bin/hmoc-steward-acp.mjs --check                                  # báo cáo phiên bản và điều kiện, không ghi tệp
node bin/hmoc-steward-acp.mjs --diagnostics                            # báo cáo môi trường & xung đột đã ẩn bí mật
```

Các cờ cài đặt hữu ích: `--scope global|project`, `--project [dir]`, `--spec <spec>`, `--check`, `--diagnostics [--json]`, `--force` (ghi `opencode.json` ngay cả khi chưa phát hiện CLI Harness nào), và `--version`. Để cấu hình thủ công cho một dự án, thêm đường dẫn tuyệt đối tới thư mục vừa build (ví dụ `"/path/to/hmoc-steward-acp"`) vào mảng `plugins` trong `<repo>/opencode.json` và xóa mọi mục `hmoc-steward-acp` cũ.

Bạn mới dùng OpenCode hoặc muốn trợ lý AI cài hộ? Xem [Hướng dẫn cài đặt nhờ trợ lý AI](./agent-install.vi.md) hoặc nạp [skills/hmoc-steward-acp-onboarding/SKILL.md](../skills/hmoc-steward-acp-onboarding/SKILL.md) vào trợ lý của bạn.

## Tính năng nổi bật

### 1. Năm Harness ACP hạng nhất

Mỗi Harness hoạt động được đăng ký làm một provider trong OpenCode với biến môi trường cô lập và quy trình đăng nhập riêng của nhà cung cấp:

| Harness | Provider OpenCode | Agent ủy quyền | Thứ tự phân giải tệp thực thi | Đăng nhập |
|---|---|---|---|---|
| **Devin** | `devin` | `devin-delegate` | `harnesses.devin.bin`, rồi `DEVIN_BIN`, rồi `devin acp` (`PATH` / vị trí cài chuẩn) | `devin auth login` hoặc `WINDSURF_API_KEY` |
| **Antigravity** | `antigravity` | `antigravity-delegate` | `AGY_ACP_BIN`, rồi `harnesses.antigravity.bin`, rồi `agy acp`, sau đó mới dự phòng `agy_acp_server.par` (macOS) / `agy_acp_server.exe` (Windows) `1.4.3` đã kiểm chứng (trên Linux, hãy cài `agy` hoặc đặt `AGY_ACP_BIN` / `harnesses.antigravity.bin`) | Đăng nhập `agy`, ACP `authenticate`, `GEMINI_API_KEY`, hoặc `/connect` |
| **Claude Agent ACP** | `claude-acp` | `claude-acp-delegate` | `CLAUDE_ACP_BIN` / `CLAUDE_CODE_ACP`, rồi `harnesses["claude-acp"].bin`, rồi `claude-agent-acp`, hoặc `npx -y @agentclientprotocol/claude-agent-acp@0.118.1` | `claude auth login` hoặc `ANTHROPIC_API_KEY` |
| **Cursor / Grok Build** | `cursor` | `cursor-delegate` | `CURSOR_AGENT_BIN` / `GROK_AGENT_BIN`, rồi `harnesses.cursor.bin` (alias `harnesses["grok-build"]` / `harnesses.grok`), rồi `cursor-agent`, `agent`, `grok`, hoặc `~/.grok/bin/agent-host` cục bộ (`2026.12.10` / Grok Build `2.x`, không tự tải gói chưa kiểm chứng) | `grok login`, `cursor-agent login`, `XAI_API_KEY`, hoặc `CURSOR_API_KEY` |
| **GitHub Copilot** | `github-copilot-acp` | `github-copilot-delegate` | `COPILOT_ACP_BIN`, rồi `harnesses["github-copilot"].bin`, rồi `copilot --acp` (hoặc `copilot-language-server --acp` với `runtimeVariant: "language-server"`) hoặc `npx` (`@github/copilot@1.0.129` / `@github/copilot-language-server@1.582.0`) | GitHub Copilot OAuth hoặc `COPILOT_GITHUB_TOKEN` / `GITHUB_TOKEN` |

> **Chọn giữa `google-ai-plan` tích hợp và `antigravity/*` của Steward:** Provider thử nghiệm `google-ai-plan` tích hợp sẵn trong OpenCode kết nối gói Google AI Ultra hợp lệ với các model Gemini mà không cần plugin, áp dụng [Unpaid Services Terms](https://ai.google.dev/gemini-api/terms#unpaid-services) của Google. Dùng `antigravity/*` của Steward khi bạn muốn OpenCode chạy qua Antigravity CLI hoặc máy chủ ACP cục bộ và dùng các model mà máy chủ đó quảng bá, lưu ý tài khoản cá nhân của Antigravity CLI vẫn cho phép thu thập dữ liệu Interactions trừ khi bạn tắt trong cài đặt (điều khoản doanh nghiệp, Workspace và GCP áp dụng riêng). Xem [Google AI Ultra và Antigravity](./support.vi.md#google-ai-ultra-và-antigravity), [OpenCode Providers](https://opencode.ai/docs/providers/#google) và [kho tài liệu Antigravity CLI chính thức](https://github.com/google-antigravity/antigravity-cli).

### 2. Khám phá danh mục lúc khởi động không cần thiết lập

- **Không cần wizard hay lượt prompt thử:** Khi nạp plugin, `hmoc-steward-acp` chạy phép dò khởi động giới hạn (`session/new` với không khung `session/prompt` và không tự đăng nhập) rồi chỉ công bố các model và biến thể effort mà máy chủ thực sự quảng bá.
- **Biến thể effort chính xác:** Chọn `provider/model` hoặc `provider/model#variant` (ví dụ `devin/swe-2-high#max`) ngay trong model picker của OpenCode.
- **Dòng `nd-delegate` & mặc định Copilot miễn phí:** Khi đã khám phá được model cụ thể, `nd-delegate` được đánh dấu ngừng khuyến nghị khỏi model picker nhưng vẫn phân giải được khi chỉ định trực tiếp. Khi chưa có danh mục lưu đệm, dòng này giữ hoạt động dưới nhãn **Foreign-default route**, và hiển thị **Auto / Account default** với các tài khoản đã xác thực không liệt kê model như GitHub Copilot miễn phí `1.0.129`.
- **Bỏ qua theo tiến trình:** Đặt `HMOC_STEWARD_STARTUP_DISCOVERY=off` để tắt phép dò khởi động cho một tiến trình.

### 3. Model toàn phiên và ủy quyền phiên con qua `subagent`

- **Chế độ toàn phiên:** Chọn `devin/<model>`, `antigravity/<model>`, `claude-acp/<model>`, `cursor/<model>`, hoặc `github-copilot-acp/<model>` trong model picker để chạy mọi lượt của phiên trên Harness đó.
- **Chế độ phiên con:** Yêu cầu agent gọi công cụ `subagent` tích hợp của OpenCode với `agent: "devin-delegate"`, `"antigravity-delegate"`, `"claude-acp-delegate"`, `"cursor-delegate"`, hoặc `"github-copilot-delegate"`, kèm `model` và `background: true` tùy chọn.
- **Tiếp tục và hủy mượt mà:** Truyền `sessionID` trả về để nối lại hội thoại con qua `session/load` khi Harness hỗ trợ. Hủy lượt đang chạy sẽ gửi `session/cancel` tới phiên ngoại lai và chờ tất toán.

### 4. Đồng bộ đa tài khoản `/connect`, compaction và khôi phục sau khởi động lại

- **Đồng bộ tài khoản gốc:** Tài khoản đăng nhập qua `/connect` của OpenCode được đồng bộ hai chiều với giao diện quản lý provider mà không cần sao chép thông tin xác thực thủ công, cùng thư mục cô lập theo từng tài khoản (bao gồm `GROK_HOME` và `APPDATA`/`LOCALAPPDATA` trên Windows).
- **OpenCode sở hữu bản ghi hội thoại:** OpenCode giữ toàn bộ lịch sử tin nhắn, diff, phần công cụ và checkpoint.
- **Liên tục qua `/compact` và khởi động lại:** Khi bạn chạy `/compact` hoặc khởi động lại OpenCode, các phiên gắn kết vẫn tiếp tục được, giữ nguyên quyền của agent đang hoạt động và xoay vòng sạch sang phiên ngoại lai mới khi cần mà không mất ngữ cảnh.

### 5. Giao diện quản lý gốc trên TUI và Desktop GUI

- **Lệnh TUI:** Chạy `/acp-harnesses` (alias `/harnesses` và `/acp`, lệnh `steward.acp.harnesses`).
- **Desktop GUI:** Mở **Settings** > **ACP Harnesses** (hoặc chạy `/acp-harnesses`). Plugin Desktop/Web GUI Psychoscript (`gui/plugin.toml`, contract `1.22`) yêu cầu OpenCode `>= 2.6.0`, trong khi server và TUI vẫn tương thích OpenCode V2 `>=2.1.4 <3`.
- **Tùy chọn theo dự án trong `opencode.json`:** Cấu hình đường dẫn tệp thực thi, cầu nối gọi ngược subagent và biến thể runtime của Copilot:

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/hmoc-steward-acp",
      "options": {
        "harnesses": {
          "devin": {
            "bin": "devin"
          },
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

- `harnesses.<id>.bin` đặt đường dẫn hoặc tên lệnh thực thi tường minh và báo lỗi ngay nếu không phân giải được.
- `harnesses.<id>.bridge` nhận `boolean | "same-provider" | "same-provider-auto"` (mặc định `true`, bật gọi ngược `subagent` xuyên provider; `"same-provider"` và `"same-provider-auto"` cho phép `"self"`, các provider gốc của OpenCode và agent cùng provider trong khi từ chối các Harness ACP ngoại lai khác; `false` tắt cầu nối).
- `harnesses.<id>.runtimeVariant` nhận `"cli"` hoặc `"language-server"` cho `github-copilot`.
- Khóa cấp cao nhất `granularDenyPolicy` nhận `"explicit-only"` (mặc định: từ chối thường chỉ có hiệu lực một lần, không tự lưu) hoặc `"persist-plain-reject"` (chủ động bật lưu khi từ chối thường). Tùy chọn khai báo trong `opencode.json(c)` ưu tiên theo từng trường hơn các ghi đè KV từ giao diện.
- Bên trong `harnesses.<id>`, các khóa hoạt động là `bin`, `bridge` và `runtimeVariant`. `harnesses.claude` (ánh xạ sang `harnesses["claude-acp"]`), `harnesses["grok-build"]` và `harnesses.grok` (ánh xạ sang `harnesses.cursor`) phát cảnh báo ngừng khuyến nghị và ánh xạ về ID chuẩn; khóa cũ `models` cùng các khóa mới chưa ngừng hỗ trợ chỉ ghi cảnh báo rồi bỏ qua, còn các khóa có dạng thông tin xác thực đã biết cùng các khóa đã ngừng hỗ trợ (như khóa bỏ qua quyền hoặc khóa chọn model/thinking) đều làm từ chối nạp plugin kèm tên khóa.

### 6. Quyền chuẩn hóa xuyên Harness, lưu `Allow always` theo dự án và chẩn đoán

- **Quy tắc OpenCode luôn quyết định:** Yêu cầu `session/request_permission` từ phiên ngoại lai (kể cả từ subagent nội bộ của Harness) đi qua pipeline quyền của OpenCode, nơi `deny` tường minh và các mốc bảo vệ bí mật (`.env`, `.ssh`, `.aws`, kho xác thực) luôn có hiệu lực và chấp thuận một lần không bao giờ tự nâng thành luôn cho phép.
- **Lưu `Allow always` theo dự án:** Khi bạn chọn **Allow always** cho lệnh shell đơn sạch (chỉ lưu đúng lệnh nguyên văn, không tự mở rộng wildcard) hoặc origin web (`https://host/*`), OpenCode lưu vào kho quyền theo dự án và tôn trọng chính sách save/auto của OpenCode. Từ chối thường mặc định chỉ áp dụng một lần (`granularDenyPolicy: "explicit-only"`).
- **Giới hạn workspace và chẩn đoán đa nền tảng:** Thao tác đọc và ghi tệp phía client xác minh đường dẫn chuẩn `realpath` trên macOS, Linux, WSL và Windows và không bao giờ nhận thông tin xác thực qua tùy chọn plugin. Kiểm tra chẩn đoán chỉ đọc bằng `node bin/hmoc-steward-acp.mjs --diagnostics` (kèm liên kết [biểu mẫu Compatibility Conflict](https://github.com/shynlee04/hmoc-steward-acp/issues/new?template=harness_compat_conflict.yml) khi có xung đột thật), hoặc ngay trong phiên OpenCode qua `hmoc_steward_doctor` và `/acp-doctor`. Xem [SECURITY.md](../SECURITY.md) để nắm đầy đủ mô hình an toàn.

## Yêu cầu và cách tắt plugin

- **OpenCode V2:** Cần có trên `PATH` (hoặc `~/.opencode/bin/opencode`) trong khoảng `@opencode/plugin` `>=2.1.4 <3` (baseline đã kiểm chứng `2.6.7`; Desktop/Web GUI Psychoscript yêu cầu `>= 2.6.0`). OpenCode V1 không được hỗ trợ.
- **Công cụ build cho bản cài từ GitHub:** `git`, `Bun >= 1.3.0`, và `Node.js >= 20` để clone, cài phụ thuộc, build `dist/tui.js` và chạy trình cài đặt cục bộ.
- **Ít nhất một Harness hoạt động:** Phân giải được qua `PATH`, biến môi trường, `harnesses.<id>.bin`, hoặc bản dự phòng `1.4.3` của Antigravity trên macOS/Windows. Truyền `--force` cho `node bin/hmoc-steward-acp.mjs --spec "$(pwd)"` để ghi `opencode.json` trước khi cài CLI Harness.
- **Nâng cấp từ `<= 0.8.1`:** ID đăng ký plugin nay thống nhất là `hmoc-steward-acp`. Lần khởi động đầu tiên tự sao chép một lần dữ liệu trên đĩa (`provider-secrets.json`, `accounts/`, `antigravity-acp/`, `owned-processes/` — chỉ chép tệp còn thiếu, quyền riêng tư, giữ nguyên thư mục cũ). Tùy chọn khai báo trong `opencode.json(c)` và tài khoản `/connect` của OpenCode được giữ tự động; vì OpenCode phân tách KV plugin theo ID, trạng thái chỉ nằm trong KV (binding phiên trước `0.9.0`, danh mục lưu đệm, ghi đè chỉ lưu trên giao diện `/acp-harnesses`, deny chi tiết đã lưu và chỉ mục tài khoản cục bộ trong KV) sẽ khởi tạo sạch dưới `hmoc-steward-acp`.

Để tắt plugin mà không gỡ cài đặt, loại trừ ID đăng ký của plugin trong `opencode.json` (bí danh cũ `"-hivemind-steward-oc-devin"` vẫn được hỗ trợ kèm cảnh báo ngừng khuyến nghị):

```json
{ "plugins": ["-hmoc-steward-acp"] }
```

## Tài liệu hướng dẫn

- [Hướng dẫn bắt đầu nhanh](./quickstart.vi.md) ([English](./quickstart.md)) — điều kiện tiên quyết, cài đặt, lưu ý bảo mật `opencode/big-pickle` và lượt chạy đầu tiên
- [Hướng dẫn vận hành](./operations.vi.md) ([English](./operations.md)) — khám phá khởi động, chọn model, phiên con, quyền và tùy chọn
- [Tham chiếu hỗ trợ và an toàn](./support.vi.md) ([English](./support.md)) — chẩn đoán lỗi, doctor, so sánh `google-ai-plan` và `antigravity/*`, ranh giới xác thực, khôi phục và giới hạn nền tảng
- [Hướng dẫn cài đặt nhờ trợ lý AI](./agent-install.vi.md) ([English](./agent-install.md)) — mẫu lệnh copy-paste và danh sách kiểm tra cho trợ lý AI
- [Skill cài đặt tự động](../skills/hmoc-steward-acp-onboarding/SKILL.md) — tệp `SKILL.md` độc lập cho trợ lý lập trình AI
- [Nhật ký thay đổi](../CHANGELOG.md) · [Bảo mật](../SECURITY.md) · [Giấy phép](../LICENSE)

## Phạm vi phân phối và kho mã nguồn

Cài đặt `hmoc-steward-acp` từ kho GitHub công khai tại [github.com/shynlee04/hmoc-steward-acp](https://github.com/shynlee04/hmoc-steward-acp) (thẻ `v0.9.0`; xem mục [Cài đặt nhanh](#cài-đặt-nhanh)). Kho mã nguồn phân phối mã nguồn runtime sạch, bộ kiểm thử gốc, CI và tài liệu dành cho người dùng cuối. Kho này **không** mở tiếp nhận đóng góp mã nguồn hay pull request từ bên ngoài.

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
| **Kho GitHub** | [github.com/shynlee04/hmoc-steward-acp](https://github.com/shynlee04/hmoc-steward-acp) | Kho mã nguồn và cài đặt thẻ `v0.9.0` |
