# Hướng dẫn vận hành (Operations)

> [!NOTE]
> English is canonical ([operations.md](./operations.md)). Bản tiếng Anh là bản chuẩn; hướng dẫn tiếng Việt này được đồng bộ cho phiên bản `0.7.0`.

Tài liệu này mô tả hành vi vận hành hằng ngày của `hmoc-steward-acp`: những thành phần đăng ký lúc nạp plugin, cách khám phá danh mục chi phối việc chọn model, cách phiên con chạy và hủy, cơ chế OpenCode kiểm soát quyền và cách phiên duy trì liên tục qua compaction và khởi động lại.

## 1. Thành phần đăng ký khi nạp plugin

Lúc khởi động, plugin xác minh host OpenCode V2 cung cấp đầy đủ các hook plugin, phiên và quyền bắt buộc. Nếu thiếu năng lực host bắt buộc, quá trình đăng ký từ chối và nêu rõ phần bị thiếu.

Khi host đạt yêu cầu, plugin đăng ký cho từng Harness đang hoạt động (`devin`, `antigravity`, `claude-acp`, `cursor`, và `github-copilot`):

- **Provider OpenCode gốc:** `devin`, `antigravity`, `claude-acp`, `cursor`, và `github-copilot-acp` (provider HTTP `github-copilot` tích hợp sẵn của OpenCode được giữ nguyên). Mỗi provider công bố `nd-delegate` cùng các dòng model đã xác minh khi khám phá khởi động.
- **Role agent cho `subagent`:** `devin-delegate`, `antigravity-delegate`, `claude-acp-delegate`, `cursor-delegate`, và `github-copilot-delegate`.
- **Hook phiên và ngôn ngữ:** Định tuyến yêu cầu model, quyết định thử lại, lịch sử hội thoại, đồng bộ compaction và phân giải model qua phiên ACP ngoại lai.
- **Kiểm tra lựa chọn trên `subagent` tích hợp:** Từ chối các namespace cũ hoặc chưa đăng ký kèm tên provider chuẩn.

Các giao diện quản lý tùy chọn—TUI `/acp-harnesses` (lệnh `steward.acp.harnesses`, alias `/harnesses`, `/acp`) và Desktop GUI **Settings** > **ACP Harnesses**—đồng bộ tài khoản hai chiều với OpenCode `/connect`.

## 2. Chọn model và effort

Tham chiếu model có dạng `provider/model` hoặc `provider/model#variant`. Tiền tố provider xác định provider của Harness, còn ID model giữ nguyên theo ID do máy chủ ACP quảng bá.

- **Dòng công bố đến từ khám phá thực tế.** Khám phá khởi động mở một `session/new` cho mỗi Harness đã đăng nhập, gửi không khung `session/prompt` nào và chỉ lưu đệm danh mục khi máy chủ trả dữ liệu model thật.
- **Vô hiệu hóa bộ đệm theo phạm vi.** Dữ liệu model lưu đệm gắn với từng Harness, tệp thực thi ACP, phiên đăng nhập và thư mục dự án. Khi đổi tệp thực thi hoặc đổi tài khoản, các dòng cũ bị rút lại thay vì hiển thị phỏng đoán.
- **Effort xuất hiện dưới dạng biến thể.** Tùy chọn mức suy luận được công bố thành hậu tố `#variant` (ví dụ `devin/swe-2-high#max`). Không có khóa thinking ở mức plugin.
- **Foreign-default route.** `nd-delegate` để chính phiên ngoại lai quyết định model và không khẳng định năng lực nào ngoài bằng chứng thực. Đây là dòng duy nhất khi chưa có danh mục được lưu đệm.

Đặt `HMOC_STEWARD_STARTUP_DISCOVERY=off` để bỏ qua phép dò khởi động cho một tiến trình.

## 3. Phiên con, tiếp tục và hủy lượt

- **Tạo phiên con.** Gọi công cụ `subagent` tích hợp với `agent: "devin-delegate"`, `"antigravity-delegate"`, `"claude-acp-delegate"`, `"cursor-delegate"`, hoặc `"github-copilot-delegate"` sẽ tạo một phiên con OpenCode thật. Truyền `model` để ghim model đã công bố, hoặc bỏ trống để giữ mặc định của phiên ngoại lai.
- **Chạy song song trên OpenCode `2.4.5`.** Các phiên con `subagent` chạy bất đồng bộ, trả `sessionID` ngay và thông báo cho phiên cha khi hoàn tất để nhiều tác vụ độc lập chạy đồng thời.
- **Quyền sở hữu lượt và hàng đợi prompt.** Lượt đang chạy tách biệt với binding lưu bền vững; lệnh bổ sung giữa lượt được xếp hàng mượt đến khi lượt hiện tại tất toán, và chuyển Harness hoặc provider gốc sẽ dọn cache driver cũ.
- **Tiếp tục phiên con.** Truyền `sessionID` của phiên con để nối lại hội thoại. Driver gắn lại phiên ngoại lai bằng `session/load` khi Harness hỗ trợ; nếu không hỗ trợ hoặc lệch tài khoản/kho lưu trữ, binding dừng kèm lỗi rõ ràng thay vì tự mở phiên thay thế.
- **Hủy lượt.** Hủy lượt ở phiên cha hoặc phiên con gửi `session/cancel` tới phiên ngoại lai và chờ tất toán trước khi giải phóng khóa lượt.
- **Subagent nội bộ của Harness.** Khi Harness tự tạo agent con nội bộ có quan hệ cha con xác thực, Steward chiếu các phiên con đó vào cây phiên của OpenCode để tiến độ hiển thị trực tiếp trên giao diện.

## 4. Quyền và chính sách của host

- **Quy tắc OpenCode quyết định.** Mọi yêu cầu `session/request_permission` từ phiên ngoại lai đi qua pipeline quyền của OpenCode. Quy tắc đã cấu hình, phán quyết đã lưu và `deny` tường minh luôn có hiệu lực, trong đó `deny` luôn thắng.
- **Không có công tắc vượt quyền ở mức plugin.** Không có tùy chọn bỏ qua quyền theo Harness; các khóa bỏ qua quyền cũ làm từ chối nạp plugin kèm tên.
- **Harness giữ chính sách công cụ gốc.** Các phiên không bị giới hạn dùng chính sách toàn cục cộng dự án của tệp thực thi đã chọn tại thư mục làm việc của phiên.
- **Thực thi hoặc từ chối giới hạn host.** Mọi giới hạn năng lực do host đặt ra được kiểm soát trước tác vụ ngoại lai hoặc từ chối trước khi gửi prompt.
- **Tất toán công cụ trung thực.** Lời gọi công cụ ngoại lai còn treo khi lượt kết thúc tất toán bằng lỗi thiếu kết quả kết thúc rõ ràng, không tạo kết quả giả.

## 5. Lịch sử, compaction và khởi động lại

- **OpenCode sở hữu bản ghi hội thoại.** Tin nhắn, phần công cụ, diff và checkpoint nằm ở OpenCode. Các hook ngữ cảnh chiếu tin nhắn host, prompt hệ thống và nội dung skill đã chọn vào phiên ngoại lai.
- **Liên tục qua compaction.** Khi OpenCode nén phiên (`/compact`), các peer ACP tương thích đồng bộ tại chỗ. Khi OpenCode tự nén hoặc peer đang lạnh, Steward phát hiện ranh giới compaction và xoay vòng sạch sang phiên ngoại lai mới được gieo mầm bằng bản tóm tắt cùng các lượt sau compaction.
- **Binding bền vững qua khởi động lại.** Bản ghi lưu trữ phân tách phiên cha/con sở hữu trực tiếp với phiên con ngoại lai quan sát được. Lệch tài khoản hoặc kho lưu trữ sẽ bị từ chối kèm lỗi có tên thay vì âm thầm tạo phiên thay thế.

## 6. Tùy chọn tệp thực thi và cầu nối MCP

Các khóa tùy chọn hoạt động trong `harnesses.<id>` ở `opencode.json`:

| Tùy chọn | Tác dụng |
|---|---|
| `harnesses.devin.bin` | Tệp thực thi ACP của Devin; ưu tiên hơn `DEVIN_BIN`. |
| `harnesses.antigravity.bin` | Ghi đè Antigravity tường minh. Thứ tự ưu tiên: `AGY_ACP_BIN`, `harnesses.antigravity.bin`, `agy` trên `PATH` hoặc vị trí chuẩn (`agy acp`), sau đó mới dùng `agy_acp_server.{par,exe}` (`1.4.3`) được quản lý khi thiếu `agy`. |
| `harnesses["claude-acp"].bin` | Ghi đè Claude Agent ACP (`CLAUDE_ACP_BIN` / `CLAUDE_CODE_ACP` ưu tiên trước); khóa cũ `harnesses.claude.bin` phát cảnh báo lúc khởi động và ánh xạ sang `claude-acp`. |
| `harnesses.cursor.bin` | Ghi đè Cursor ACP (`CURSOR_AGENT_BIN` ưu tiên trước). Từ chối tự tải gói chưa xác thực. |
| `harnesses["github-copilot"].bin` | Ghi đè GitHub Copilot ACP (`COPILOT_ACP_BIN` ưu tiên trước). |
| `harnesses.<id>.runtimeVariant` | `"cli" \| "language-server"` (chọn `@github/copilot@1.0.119 --acp` hoặc `@github/copilot-language-server@1.576.0 --acp` cho `github-copilot`). |
| `harnesses.<id>.bridge` | `boolean \| "same-provider" \| "same-provider-auto"`, mặc định `true` khi bỏ trống. Điều khiển quyền gọi ngược MCP `opencode_subagent`. |

- Một ghi đè `bin` tường minh không phân giải được sẽ báo lỗi ngay mà không rơi sang ứng viên khác.
- Với `bridge: true` (mặc định), phiên ngoại lai có thể gọi ngược các agent OpenCode xuyên provider qua `subagent` tích hợp với chỉ năng lực `delegate`; `"same-provider"` và `"same-provider-auto"` giới hạn về `"self"` và agent cùng provider, còn `false` tắt cầu nối theo cơ chế đóng an toàn.
- Khóa lạ ở cấp cao nhất bị bỏ qua; bên trong `harnesses.<id>`, chỉ `bin`, `bridge` và `runtimeVariant` hoạt động (`models` cảnh báo và bị bỏ qua; `harnesses.claude` cảnh báo và ánh xạ sang `claude-acp`; mọi khóa khác từ chối nạp plugin kèm tên).

## 7. Tài liệu liên quan

- Cài đặt, điều kiện tiên quyết và lưu ý bảo mật `opencode/big-pickle`: [Hướng dẫn bắt đầu nhanh](./quickstart.vi.md) ([English](./quickstart.md))
- Chẩn đoán lỗi, xác thực, khôi phục và giới hạn nền tảng: [Tham chiếu hỗ trợ và an toàn](./support.vi.md) ([English](./support.md))
- Quy trình cài đặt nhờ trợ lý AI: [Hướng dẫn cài đặt nhờ trợ lý AI](./agent-install.vi.md) ([English](./agent-install.md))
- Tổng quan và mô hình an toàn: [README](./README.vi.md) · [Changelog](../CHANGELOG.md) · [Security](../SECURITY.md)
