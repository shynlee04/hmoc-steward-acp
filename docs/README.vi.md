<div align="center">

# hmoc-steward-acp

**Chạy Devin, Antigravity, Claude Agent ACP, Cursor / Grok Build và GitHub Copilot như các provider hạng nhất trong OpenCode V2.**

<p><a href="../README.md">English</a> · <strong>Tiếng Việt</strong></p>
<p><a href="https://www.npmjs.com/package/hmoc-steward-acp"><img src="https://img.shields.io/badge/npm-0.8.1-CB3837?style=for-the-badge&logo=npm&logoColor=white" alt="Phiên bản npm 0.8.1" /></a> <a href="../LICENSE"><img src="https://img.shields.io/badge/license-MIT-2563EB?style=for-the-badge" alt="Giấy phép MIT" /></a> <a href="https://opencode.ai"><img src="https://img.shields.io/badge/OpenCode_V2-%3E%3D2.1.4_%3C3-111827?style=for-the-badge" alt="Tương thích OpenCode V2" /></a> <a href="https://www.youtube.com/@Elecosys"><img src="https://img.shields.io/badge/YouTube-%40Elecosys-FF0000?style=for-the-badge&logo=youtube&logoColor=white" alt="Kênh YouTube @Elecosys" /></a> <a href="https://ko-fi.com/shynlee04"><img src="https://img.shields.io/badge/Ko--fi-Support-FF5E5B?style=for-the-badge&logo=ko-fi&logoColor=white" alt="Ủng hộ qua Ko-fi" /></a> <a href="https://buymeacoffee.com/shynlee04l"><img src="https://img.shields.io/badge/Buy_Me_a_Coffee-Donate-FFDD00?style=for-the-badge&logo=buy-me-a-coffee&logoColor=black" alt="Ủng hộ qua Buy Me a Coffee" /></a></p>
</div>

> [!NOTE]
> English is canonical ([README.md](../README.md)). Bản tiếng Anh là bản chuẩn; bản tiếng Việt này được đồng bộ đầy đủ với phiên bản `0.8.1`.

`hmoc-steward-acp` biến năm agent hỗ trợ ACP — **Devin**, **Antigravity**, **Claude Agent ACP**, **Cursor / Grok Build** và **GitHub Copilot** — thành các provider gốc trong OpenCode V2. Bạn chọn model của từng Harness trực tiếp trong OpenCode hoặc giao việc cho các phiên con, trong khi OpenCode quản lý toàn bộ lịch sử hội thoại, diff, kết quả công cụ và thẻ duyệt quyền theo dự án tại một nơi. Tài liệu cho `0.8.1`.

## Cài đặt nhanh

Cài đặt toàn cục qua OpenCode:

```bash
opencode plugin add hmoc-steward-acp@0.8.1
```

Hoặc chạy trình cài đặt đi kèm để kiểm tra OpenCode V2 cùng các tệp thực thi Harness, xuất báo cáo chẩn đoán đã ẩn bí mật và ghi cấu hình vào `opencode.json`:

```bash
npx hmoc-steward-acp                 # kiểm tra điều kiện và ghi cấu hình toàn cục
npx hmoc-steward-acp --project .     # ghi vào <dir>/opencode.json cho dự án hiện tại
npx hmoc-steward-acp --check         # báo cáo phiên bản và điều kiện, không ghi tệp
npx hmoc-steward-acp --diagnostics   # báo cáo môi trường & xung đột đã ẩn bí mật
```

Các cờ cài đặt hữu ích: `--scope global|project`, `--project [dir]`, `--spec <spec>`, `--check`, `--diagnostics [--json]`, `--force` (ghi `opencode.json` ngay cả khi chưa phát hiện CLI Harness nào), và `--version`. Để cấu hình thủ công cho một dự án, thêm `"hmoc-steward-acp@0.8.1"` vào mảng `plugins` trong `<repo>/opencode.json`.

Bạn mới dùng OpenCode hoặc muốn trợ lý AI cài hộ? Xem [Hướng dẫn cài đặt nhờ trợ lý AI](./agent-install.vi.md) hoặc nạp [skills/hmoc-steward-acp-onboarding/SKILL.md](../skills/hmoc-steward-acp-onboarding/SKILL.md) vào trợ lý của bạn.

## Tính năng nổi bật

### 1. Năm Harness ACP hạng nhất

Mỗi Harness hoạt động được đăng ký làm một provider trong OpenCode với biến môi trường cô lập và quy trình đăng nhập riêng của nhà cung cấp:

| Harness | Provider OpenCode | Agent ủy quyền | Thứ tự phân giải tệp thực thi | Đăng nhập |
|---|---|---|---|---|
| **Devin** | `devin` | `devin-delegate` | `harnesses.devin.bin`, rồi `DEVIN_BIN`, rồi `devin acp` (`PATH` / vị trí cài chuẩn) | `devin auth login` hoặc `WINDSURF_API_KEY` |
| **Antigravity** | `antigravity` | `antigravity-delegate` | `AGY_ACP_BIN`, rồi `harnesses.antigravity.bin`, rồi `agy acp`, sau đó mới dự phòng `agy_acp_server.par` (macOS) / `agy_acp_server.exe` (Windows) `1.4.3` đã kiểm chứng (trên Linux, hãy cài `agy` hoặc đặt `AGY_ACP_BIN` / `harnesses.antigravity.bin`) | Đăng nhập `agy`, ACP `authenticate`, `GEMINI_API_KEY`, hoặc `/connect` |
| **Claude Agent ACP** | `claude-acp` | `claude-acp-delegate` | `CLAUDE_ACP_BIN` / `CLAUDE_CODE_ACP`, rồi `harnesses["claude-acp"].bin`, rồi `claude-agent-acp`, hoặc `npx -y @agentclientprotocol/claude-agent-acp@0.117.1` | `claude auth login` hoặc `ANTHROPIC_API_KEY` |
| **Cursor / Grok Build** | `cursor` | `cursor-delegate` | `CURSOR_AGENT_BIN` / `GROK_AGENT_BIN`, rồi `harnesses.cursor.bin` (alias `harnesses["grok-build"]` / `harnesses.grok`), rồi `cursor-agent`, `agent`, `grok`, hoặc `~/.grok/bin/agent-host` cục bộ (`2026.12.10` / Grok Build `2.x`, không tự tải gói chưa kiểm chứng) | `grok login`, `cursor-agent login`, `XAI_API_KEY`, hoặc `CURSOR_API_KEY` |
| **GitHub Copilot** | `github-copilot-acp` | `github-copilot-delegate` | `COPILOT_ACP_BIN`, rồi `harnesses["github-copilot"].bin`, rồi `copilot --acp` (hoặc `copilot-language-server --acp` với `runtimeVariant: "language-server"`) hoặc `npx` (`@github/copilot@1.0.125` / `@github/copilot-language-server@1.580.1`) | GitHub Copilot OAuth hoặc `COPILOT_GITHUB_TOKEN` / `GITHUB_TOKEN` |

### 2. Khám phá danh mục lúc khởi động không cần thiết lập

- **Không cần wizard hay lượt prompt thử:** Khi nạp plugin, `hmoc-steward-acp` chạy phép dò khởi động giới hạn (`session/new` với không khung `session/prompt` và không tự đăng nhập) rồi chỉ công bố các model và biến thể effort mà máy chủ thực sự quảng bá.
- **Biến thể effort chính xác:** Chọn `provider/model` hoặc `provider/model#variant` (ví dụ `devin/swe-2-high#max`) ngay trong model picker của OpenCode.
- **Dòng `nd-delegate` & mặc định Copilot miễn phí:** Mỗi provider công bố `nd-delegate` (hiển thị **Auto / Account default** khi tài khoản đã xác thực như GitHub Copilot miễn phí mở phiên không liệt kê model cụ thể, và **Foreign-default route** khi chưa có danh mục được lưu đệm).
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
- **Desktop GUI:** Mở **Settings** > **ACP Harnesses** (hoặc chạy `/acp-harnesses`).
- **Tùy chọn theo dự án trong `opencode.json`:** Cấu hình đường dẫn tệp thực thi, cầu nối gọi ngược subagent và biến thể runtime của Copilot:

```jsonc
{
  "plugins": [
    {
      "package": "hmoc-steward-acp",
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
- Bên trong `harnesses.<id>`, các khóa hoạt động là `bin`, `bridge` và `runtimeVariant`. `harnesses.claude` (ánh xạ sang `harnesses["claude-acp"]`), `harnesses["grok-build"]` và `harnesses.grok` (ánh xạ sang `harnesses.cursor`) phát cảnh báo ngừng khuyến nghị và ánh xạ về ID chuẩn; khóa cũ `models` cùng các khóa mới chưa ngừng hỗ trợ chỉ ghi cảnh báo rồi bỏ qua, còn các khóa có dạng thông tin xác thực đã biết cùng các khóa đã ngừng hỗ trợ (như khóa bỏ qua quyền hoặc khóa chọn model/thinking) đều làm từ chối nạp plugin kèm tên khóa.

### 6. Quyền chuẩn hóa xuyên Harness, lưu `Allow always` theo dự án và chẩn đoán

- **Quy tắc OpenCode luôn quyết định:** Yêu cầu `session/request_permission` từ phiên ngoại lai (kể cả từ subagent nội bộ của Harness) đi qua pipeline quyền của OpenCode, nơi `deny` tường minh và các mốc bảo vệ bí mật (`.env`, `.ssh`, `.aws`, kho xác thực) luôn có hiệu lực và chấp thuận một lần không bao giờ tự nâng thành luôn cho phép.
- **Lưu `Allow always` theo dự án:** Khi bạn chọn **Allow always** cho lệnh shell đơn sạch (chỉ lưu đúng lệnh nguyên văn, không tự mở rộng wildcard) hoặc origin web (`https://host/*`), OpenCode lưu vào kho quyền theo dự án và tôn trọng chính sách save/auto của OpenCode.
- **Giới hạn workspace và chẩn đoán đa nền tảng:** Thao tác đọc và ghi tệp phía client xác minh đường dẫn chuẩn `realpath` trên macOS, Linux, WSL và Windows và không bao giờ nhận thông tin xác thực qua tùy chọn plugin. Chạy `npx hmoc-steward-acp --diagnostics` để xuất báo cáo đã ẩn bí mật hoặc gửi xung đột tương thích thật qua [biểu mẫu Compatibility Conflict](https://github.com/shynlee04/hmoc-steward-acp/issues/new?template=harness_compat_conflict.yml). Xem [SECURITY.md](../SECURITY.md) để nắm đầy đủ mô hình an toàn.

## Yêu cầu và cách tắt plugin

- **OpenCode V2:** Cần có trên `PATH` (hoặc `~/.opencode/bin/opencode`) trong khoảng `@opencode/plugin` `>=2.1.4 <3` (baseline `2.5.1`). OpenCode V1 không được hỗ trợ.
- **Ít nhất một Harness hoạt động:** Phân giải được qua `PATH`, biến môi trường, `harnesses.<id>.bin`, hoặc bản dự phòng `1.4.3` của Antigravity trên macOS/Windows. Truyền `--force` cho `npx hmoc-steward-acp` để ghi `opencode.json` trước khi cài CLI Harness.

Để tắt plugin mà không gỡ cài đặt, loại trừ ID đăng ký cố định của plugin trong `opencode.json`:

```json
{ "plugins": ["-hivemind-steward-oc-devin"] }
```

## Tài liệu hướng dẫn

- [Hướng dẫn bắt đầu nhanh](./quickstart.vi.md) ([English](./quickstart.md)) — điều kiện tiên quyết, cài đặt, lưu ý bảo mật `opencode/big-pickle` và lượt chạy đầu tiên
- [Hướng dẫn vận hành](./operations.vi.md) ([English](./operations.md)) — khám phá khởi động, chọn model, phiên con, quyền và tùy chọn
- [Tham chiếu hỗ trợ và an toàn](./support.vi.md) ([English](./support.md)) — chẩn đoán lỗi, ranh giới xác thực, khôi phục và giới hạn nền tảng
- [Hướng dẫn cài đặt nhờ trợ lý AI](./agent-install.vi.md) ([English](./agent-install.md)) — mẫu lệnh copy-paste và danh sách kiểm tra cho trợ lý AI
- [Skill cài đặt tự động](../skills/hmoc-steward-acp-onboarding/SKILL.md) — tệp `SKILL.md` độc lập cho trợ lý lập trình AI
- [Nhật ký thay đổi](../CHANGELOG.md) · [Bảo mật](../SECURITY.md) · [Giấy phép](../LICENSE)

## Phạm vi phân phối và kho mã nguồn

Cài đặt `hmoc-steward-acp` từ npm (`opencode plugin add hmoc-steward-acp@0.8.1` hoặc `npx hmoc-steward-acp`). Kho GitHub công khai tại [github.com/shynlee04/hmoc-steward-acp](https://github.com/shynlee04/hmoc-steward-acp) phân phối mã nguồn runtime sạch, bộ kiểm thử gốc, CI và tài liệu dành cho người dùng cuối. Kho này **không** mở tiếp nhận đóng góp mã nguồn hay pull request từ bên ngoài.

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
| **Gói npm** | [npmjs.com/package/hmoc-steward-acp](https://www.npmjs.com/package/hmoc-steward-acp) | Kênh phân phối npm chính thức |
