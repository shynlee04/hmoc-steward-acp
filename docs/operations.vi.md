# Hướng dẫn vận hành (Operations)

> [!NOTE]
> English is canonical ([operations.md](./operations.md)). Bản tiếng Anh là bản chuẩn; hướng dẫn tiếng Việt này luôn được đồng bộ với nhánh chính trên GitHub.

Tài liệu này mô tả hành vi vận hành hằng ngày của `hmoc-steward-acp`: những thành phần đăng ký lúc nạp plugin, cách khám phá danh mục chi phối việc chọn model, cách phiên con chạy và hủy, cơ chế OpenCode kiểm soát quyền và lưu **Allow always** theo dự án, và cách phiên duy trì liên tục qua compaction và khởi động lại.

## 1. Thành phần đăng ký khi nạp plugin

Lúc khởi động, plugin xác minh host OpenCode V2 cung cấp đầy đủ các hook plugin, phiên và quyền bắt buộc. Nếu thiếu năng lực host bắt buộc, quá trình đăng ký từ chối và nêu rõ phần bị thiếu; các hook tùy chọn bị thiếu sẽ hạ cấp an toàn kèm cảnh báo.

Khi host đạt yêu cầu, plugin đăng ký cho từng Harness đang hoạt động (`devin`, `antigravity`, `claude-acp`, `cursor`, và `github-copilot`):

- **Provider OpenCode gốc:** `devin`, `antigravity`, `claude-acp`, `cursor` (Cursor / Grok Build), và `github-copilot-acp` (các provider tích hợp sẵn `github-copilot` và `google-ai-plan` của OpenCode được giữ nguyên). Mỗi provider công bố `nd-delegate` cùng các dòng model đã xác minh khi khám phá khởi động. Nếu một plugin khác đã sở hữu một ID provider, chỉ Harness xung đột đó bị cô lập để các Harness còn lại vẫn hoạt động bình thường. Provider thử nghiệm `google-ai-plan` của OpenCode và `antigravity/*` chạy ACP cục bộ của Steward là hai provider tách biệt với cơ chế khám phá model và điều khoản dữ liệu riêng; xem [Google AI Ultra và Antigravity](./support.vi.md#google-ai-ultra-và-antigravity).
- **Role agent cho `subagent`:** `devin-delegate`, `antigravity-delegate`, `claude-acp-delegate`, `cursor-delegate`, và `github-copilot-delegate`.
- **Hook phiên và ngôn ngữ:** Định tuyến yêu cầu model, quyết định thử lại, lịch sử hội thoại, đồng bộ compaction và phân giải model qua phiên ACP ngoại lai.
- **Kiểm tra lựa chọn trên `subagent` tích hợp:** Từ chối các namespace cũ hoặc chưa đăng ký kèm tên provider chuẩn.
- **Hỗ trợ cài đặt & chẩn đoán chỉ đọc (khi host hỗ trợ transform tùy chọn):** Đăng ký skill `hmoc-steward-acp-onboarding` (`autoinvoke: false`), công cụ `hmoc_steward_doctor` và lệnh `/acp-doctor [harness]` mà không ghi tệp, không mở đăng nhập và không gửi prompt ra ngoài.

Các giao diện quản lý tùy chọn—TUI `/acp-harnesses` (lệnh `steward.acp.harnesses`, alias `/harnesses`, `/acp`) và Desktop/Web GUI Psychoscript **Settings** > **ACP Harnesses** (`gui/plugin.toml`, contract `1.22`, yêu cầu OpenCode `>= 2.6.0`)—đồng bộ tài khoản hai chiều với OpenCode `/connect`.

## 2. Chọn model và effort

Tham chiếu model có dạng `provider/model` hoặc `provider/model#variant`. Tiền tố provider xác định provider của Harness, còn ID model giữ nguyên theo ID do máy chủ ACP quảng bá.

- **Dòng công bố đến từ khám phá thực tế.** Khám phá khởi động mở một `session/new` cho mỗi Harness đã đăng nhập, gửi không khung `session/prompt` nào và chỉ lưu đệm danh mục khi máy chủ trả bằng chứng phiên hoặc model đã xác minh. Khám phá sau đăng nhập cũng chạy ngay cả khi Harness dùng dự phòng `npx` đã ghim phiên bản.
- **Vô hiệu hóa bộ đệm theo phạm vi.** Dữ liệu model lưu đệm gắn với từng Harness, tệp thực thi ACP, phiên đăng nhập và thư mục dự án. Khi đổi tệp thực thi hoặc đổi tài khoản, các dòng cũ bị rút lại thay vì hiển thị phỏng đoán; lỗi chạm hạn mức (`quota`) vẫn giữ nguyên danh mục đã lưu đệm. Giới hạn ngữ cảnh model được công bố cũng gắn chặt với tệp thực thi đang hoạt động và phiên đăng nhập hiện tại để giới hạn cũ không bao giờ mang sang tài khoản khác hoặc sau khi nâng cấp.
- **Effort xuất hiện dưới dạng biến thể.** Tùy chọn mức suy luận được công bố thành hậu tố `#variant` (ví dụ `devin/swe-2-high#max` hoặc biến thể `reasoning_effort` trên Cursor / Grok Build). Không có khóa thinking ở mức plugin.
- **Foreign-default route và Auto / Account default.** `nd-delegate` để chính phiên ngoại lai quyết định model và không khẳng định năng lực nào ngoài bằng chứng thực. Khi đã công bố model cụ thể, `nd-delegate` được đánh dấu ngừng khuyến nghị khỏi picker nhưng vẫn phân giải được cho tham chiếu tường minh. Các phiên đã xác thực nhưng không liệt kê model như GitHub Copilot miễn phí `1.0.129` giữ `nd-delegate` hoạt động với nhãn **"Auto / Account default"**; khi chưa có danh mục lưu đệm, nhãn hiển thị là **"Foreign-default route"**.

Đặt `HMOC_STEWARD_STARTUP_DISCOVERY=off` để bỏ qua phép dò khởi động cho một tiến trình.

## 3. Phiên con, tiếp tục và hủy lượt

- **Tạo phiên con.** Gọi công cụ `subagent` tích hợp với `agent: "devin-delegate"`, `"antigravity-delegate"`, `"claude-acp-delegate"`, `"cursor-delegate"`, hoặc `"github-copilot-delegate"` sẽ tạo một phiên con OpenCode thật. Truyền `model` để ghim model đã công bố, hoặc bỏ trống để giữ mặc định của phiên ngoại lai.
- **Chạy song song trên OpenCode `2.6.7`.** Các phiên con `subagent` và lời gọi cầu nối loopback dùng chung `opencode_subagent` chạy bất đồng bộ theo cơ chế đánh thức trước, trả `sessionID` ngay và đánh thức phiên cha khi hoàn tất, trong khi `opencode_subagent_cancel` xử lý lệnh hủy tường minh cho phiên con đang chạy.
- **Quyền sở hữu lượt và hàng đợi prompt.** Nhấn Enter khi câu trả lời đang hiển thị dần để đưa prompt vào hàng đợi cho đến khi lượt hiện tại kết thúc. Chọn Steer trên một prompt trong hàng đợi để ngắt lượt đang chạy và xử lý prompt đó ngay sau đó. Các phiên con vẫn chạy nền và không chặn phiên cha đang rảnh. Trạng thái lượt được giữ nguyên khi tải lại plugin hoặc chuyển provider.
- **Tiếp tục phiên con.** Truyền `sessionID` của phiên con để nối lại hội thoại. Cùng tài khoản: driver gắn lại quỹ đạo ngoại lai hiện có qua `session/load` khi được hỗ trợ, hoặc `session/resume` khi Harness ưu tiên resume; nếu không hỗ trợ cả hai, binding dừng kèm lỗi rõ ràng thay vì tự mở phiên thay thế. Khi **tài khoản đang hoạt động thay đổi**: việc tiếp tục luân chuyển có chủ đích — một quỹ đạo ngoại lai mới được gieo từ lịch sử OpenCode dưới tài khoản mới, còn binding cũ được lưu vào hồ sơ switched-out (kể cả khi binding cũ bị gián đoạn do crash). Binding bị gián đoạn dưới **cùng** tài khoản sẽ tạm dừng rõ ràng kèm lý do có tên. Lượt chạy vẫn đang diễn ra dưới tài khoản cũ không bao giờ bị chuyển tài khoản làm gián đoạn — admission mới trong lúc lượt đó chạy sẽ bị từ chối kèm thông báo chờ tất toán.
- **Hủy lượt.** Hủy lượt ở phiên cha hoặc phiên con gửi `session/cancel` tới phiên ngoại lai và chờ tất toán trước khi giải phóng khóa lượt.
- **Subagent nội bộ của Harness.** Khi Harness tự tạo agent con nội bộ có quan hệ cha con xác thực, Steward chiếu các phiên con đó vào cây phiên của OpenCode để tiến độ hiển thị trực tiếp trên giao diện và định tuyến thẻ hỏi quyền của agent con lên đúng phiên con (hiển thị nổi lên phiên gốc ngay cả khi lượt cha đã tất toán trước).

## 4. Quyền và chính sách của host

- **Quy tắc OpenCode quyết định.** Mọi yêu cầu `session/request_permission` từ phiên ngoại lai đi qua pipeline quyền của OpenCode. Quy tắc đã cấu hình, phán quyết đã lưu theo dự án, các mốc bảo vệ bí mật (`.env`, `.ssh`, `.aws`, kho token) và `deny` tường minh luôn có hiệu lực, trong đó `deny` luôn thắng.
- **Hỏi quyền tương tác và lưu `Allow always` theo dự án.** Các quy tắc `ask` được trung gian tương tác trên cả năm Harness (bao gồm tùy chọn `allow_all: "off"` của GitHub Copilot). Chọn **Allow always** lưu trực tiếp vào kho quyền theo dự án của OpenCode cho lệnh shell đơn sạch (lưu nguyên văn không tự mở rộng wildcard) và origin web (`https://host/*`) khi chính sách save/auto của OpenCode cho phép; lệnh shell ghép và yêu cầu đang stream dở chỉ hỏi từng lần.
- **Không có công tắc vượt quyền ở mức plugin.** Không có tùy chọn bỏ qua quyền theo Harness; các khóa đã ngừng hỗ trợ (như khóa bỏ qua quyền hoặc khóa chọn model/thinking) làm từ chối nạp plugin kèm tên.
- **Deny đã lưu khác cổng bị từ chối.** Mặc định (`granularDenyPolicy: "explicit-only"`), từ chối thường chỉ có hiệu lực một lần và không tự lưu; đặt `"granularDenyPolicy": "persist-plain-reject"` để chủ động lưu deny chi tiết theo dự án và tài khoản. Xóa **một** mục chỉ gỡ quy tắc đó, còn **Clear all denies** tuân theo phạm vi đang chọn trong TUI/GUI: phạm vi toàn cục gỡ mọi deny đã lưu của Harness trên mọi dự án và tài khoản, còn phạm vi dự án chỉ gỡ deny đã lưu của dự án đó cho Harness (trên mọi tài khoản). Cổng thư mục ngoài bị từ chối một lần là khác: đó là từ chối một lần từ host, không phải deny đã lưu và không có mục để xóa.
- **Harness giữ chính sách công cụ gốc.** Các phiên không bị giới hạn (kể cả bộ quy tắc `.env` mặc định của OpenCode) tiếp tục dùng chính sách toàn cục cộng dự án của tệp thực thi đã chọn tại thư mục làm việc, trong khi lớp bảo vệ mốc bí mật vẫn kiểm soát tệp nhạy cảm lúc chạy.
- **Thực thi hoặc từ chối giới hạn host.** Mọi giới hạn năng lực do host đặt ra được kiểm soát trước tác vụ ngoại lai hoặc từ chối trước khi gửi prompt.
- **Host thiếu trung gian hỏi quyền bị từ chối khi nạp.** Các yêu cầu hỏi bắt buộc (ví dụ mốc bảo vệ và câu hỏi theo phạm vi phiên con) được thực thi nhờ hook đánh giá quyền của host viết lại quyết định của host. Vì hook này bắt buộc cho các bảo đảm trên, host không cung cấp hook sẽ bị từ chối ngay lúc đăng ký kèm chẩn đoán có tên, thay vì nạp lên với câu hỏi bị suy yếu âm thầm. Thẻ quyền hay phán quyết `allow` của host đơn thuần không bao giờ được trình bày như cơ chế chứa thư mục làm việc.
- **Tất toán công cụ trung thực.** Lời gọi công cụ ngoại lai còn treo khi lượt kết thúc tất toán bằng lỗi thiếu kết quả kết thúc rõ ràng, không tạo kết quả giả.

## 5. Lịch sử, compaction và khởi động lại

- **OpenCode sở hữu bản ghi hội thoại.** Tin nhắn, phần công cụ, diff và checkpoint nằm ở OpenCode. Các hook ngữ cảnh chiếu tin nhắn host, prompt hệ thống và nội dung skill đã chọn vào phiên ngoại lai.
- **Liên tục qua compaction.** Khi OpenCode nén phiên (`/compact`), các peer ACP tương thích đồng bộ tại chỗ và giữ nguyên role agent đang hoạt động. Khi OpenCode tự nén hoặc peer đang lạnh, Steward phát hiện ranh giới compaction và xoay vòng sạch sang phiên ngoại lai mới được gieo mầm bằng bản tóm tắt cùng các lượt sau compaction, đồng thời đánh giá lại quy tắc quyền mới nhất cho phiên gốc.
- **Binding bền vững qua khởi động lại và rẽ nhánh.** Bản ghi lưu trữ phân tách phiên cha/con sở hữu trực tiếp với phiên con ngoại lai quan sát được, và phiên OpenCode được fork sẽ dùng ACP `session/fork` khi máy chủ quảng bá (hoặc gieo an toàn từ lịch sử). Ba trường hợp tiếp tục luôn phân biệt: gắn lại cùng tài khoản nối tiếp quỹ đạo hiện có; đổi tài khoản đang hoạt động luân chuyển sang quỹ đạo mới được gieo (không phải thay thế âm thầm — đây là hành vi đổi tài khoản đã công bố, binding cũ được lưu hồ sơ); binding cùng tài khoản bị gián đoạn tạm dừng kèm lý do có tên. Việc tiếp tục thông thường không bao giờ âm thầm thay bằng phiên ngoại lai không liên quan. Nâng cấp từ `<= 0.8.1` thực hiện chuyển đổi không gian tên KV OpenCode một lần sang `hmoc-steward-acp`, nên binding trước `0.9.0` bắt đầu quỹ đạo mới sạch từ lịch sử OpenCode trong khi dữ liệu trên đĩa tự sao chép một lần.

## 6. Tùy chọn tệp thực thi và cầu nối MCP

Bạn có thể chỉnh tùy chọn qua trình cấu hình CLI tương tác (`--configure` từ bản checkout cục bộ hoặc bản npm đã xác minh; tự đóng an toàn trong môi trường non-TTY/CI), trực tiếp trong OpenCode qua `/acp-harnesses` hay Desktop **Settings** > **ACP Harnesses**, hoặc khai báo trong `opencode.json` (xem [Cấu hình dễ dàng và toàn bộ tùy chọn](./quickstart.vi.md#6-cấu-hình-dễ-dàng-và-toàn-bộ-tùy-chọn) và [README](./README.vi.md#cấu-hình-dễ-dàng-và-toàn-bộ-tùy-chọn) để lấy mẫu chép-dán và danh sách cờ CLI). Các khóa tùy chọn hoạt động trong `harnesses.<id>` ở `opencode.json` (cùng khóa cấp cao nhất `granularDenyPolicy`) được liệt kê bên dưới. Xem [Điều kiện tiên quyết và đăng nhập chính thức của năm nhà cung cấp](./support.vi.md#điều-kiện-tiên-quyết-và-đăng-nhập-chính-thức-của-năm-nhà-cung-cấp) để lấy liên kết cài đặt chính thức, yêu cầu `Node >= 22` cho tuyến npm Claude ACP / Copilot CLI và dự phòng runner theo yêu cầu (khám phá khởi động không tự tải runner):

| Tùy chọn | Tác dụng |
|---|---|
| `harnesses.devin.bin` | Tệp thực thi ACP của Devin; ưu tiên hơn `DEVIN_BIN`. |
| `harnesses.antigravity.bin` | Ghi đè Antigravity tường minh. Thứ tự ưu tiên: `AGY_ACP_BIN`, `harnesses.antigravity.bin`, `agy` trên `PATH` hoặc vị trí chuẩn (`agy acp`), sau đó mới dùng `agy_acp_server.{par,exe}` (`1.4.3`) được quản lý khi thiếu `agy`. |
| `harnesses["claude-acp"].bin` | Ghi đè Claude Agent ACP (`CLAUDE_ACP_BIN` / `CLAUDE_CODE_ACP` ưu tiên trước; dự phòng `npx` theo yêu cầu tách riêng `@agentclientprotocol/claude-agent-acp@0.118.1` yêu cầu `Node >= 22`); khóa cũ `harnesses.claude.bin` phát cảnh báo lúc khởi động và ánh xạ sang `claude-acp`. |
| `harnesses.cursor.bin` | Ghi đè Cursor / Grok Build ACP (`CURSOR_AGENT_BIN` / `GROK_AGENT_BIN` ưu tiên trước; `harnesses["grok-build"]` và `harnesses.grok` phát cảnh báo ngừng khuyến nghị và ánh xạ sang `cursor`). Từ chối tự tải gói chưa xác thực. |
| `harnesses["github-copilot"].bin` | Ghi đè GitHub Copilot ACP (`COPILOT_ACP_BIN` ưu tiên trước). |
| `harnesses.<id>.runtimeVariant` | `"cli" \| "language-server"` (chọn `copilot --acp` cục bộ / dự phòng theo yêu cầu `@github/copilot@1.0.129 --acp` với `Node >= 22` hoặc `copilot-language-server --acp` cục bộ / dự phòng `@github/copilot-language-server@1.582.0 --acp` cho `github-copilot`). |
| `harnesses.<id>.bridge` | `boolean \| "same-provider" \| "same-provider-auto"`, mặc định `true` khi bỏ trống. Điều khiển quyền gọi ngược MCP loopback dùng chung `opencode_subagent` / `opencode_subagent_cancel`. |
| `granularDenyPolicy` | Khóa cấp cao nhất `"explicit-only"` (mặc định: từ chối thường chỉ có hiệu lực một lần) hoặc `"persist-plain-reject"` (chủ động bật lưu). |

- Một ghi đè `bin` tường minh không phân giải được sẽ báo lỗi ngay mà không rơi sang ứng viên khác. Chỉnh sửa mới trên giao diện `/acp-harnesses` hoặc Desktop Settings giữ hiệu lực theo từng trường cho đến khi tùy chọn khai báo tương ứng trong `opencode.json(c)` thay đổi; khi tùy chọn khai báo đó thay đổi, giá trị khai báo mới tự động chiếm ưu tiên.
- Với `bridge: true` (mặc định), phiên ngoại lai có thể gọi ngược các agent OpenCode xuyên provider qua `subagent` tích hợp với chỉ năng lực `delegate`; `"same-provider"` và `"same-provider-auto"` cho phép `"self"`, các provider gốc của OpenCode và agent cùng provider trong khi từ chối các Harness ACP ngoại lai khác, còn `false` tắt cầu nối theo cơ chế đóng an toàn.
- Khóa lạ không thuộc diện ngừng hỗ trợ ở cấp cao nhất hoặc trong `harnesses.<id>` chỉ phát cảnh báo rồi bỏ qua; các khóa hoạt động là `bin`, `bridge` và `runtimeVariant`. Khóa cũ `models` phát cảnh báo và bị bỏ qua; `harnesses.claude` (ánh xạ sang `harnesses["claude-acp"]`), `harnesses["grok-build"]` và `harnesses.grok` (ánh xạ sang `harnesses.cursor`) phát cảnh báo ngừng khuyến nghị và ánh xạ về ID chuẩn; còn các khóa có dạng thông tin xác thực đã biết cùng các khóa đã ngừng hỗ trợ (như khóa bỏ qua quyền hoặc khóa chọn model/thinking) đều từ chối nạp plugin kèm tên.

## 7. Tài liệu liên quan

- Cài đặt, điều kiện tiên quyết và lưu ý bảo mật `opencode/big-pickle`: [Hướng dẫn bắt đầu nhanh](./quickstart.vi.md) ([English](./quickstart.md))
- Chẩn đoán lỗi, `--diagnostics`, xác thực, khôi phục và giới hạn nền tảng: [Tham chiếu hỗ trợ và an toàn](./support.vi.md) ([English](./support.md))
- Quy trình cài đặt nhờ trợ lý AI: [Hướng dẫn cài đặt nhờ trợ lý AI](./agent-install.vi.md) ([English](./agent-install.md))
- Tổng quan và mô hình an toàn: [README](./README.vi.md) · [Changelog](../CHANGELOG.md) · [Security](../SECURITY.md)
