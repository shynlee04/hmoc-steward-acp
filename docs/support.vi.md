# Tham chiếu hỗ trợ và an toàn (Support & Safety)

> [!NOTE]
> English is canonical ([support.md](./support.md)). Bản tiếng Anh là bản chuẩn; tham chiếu tiếng Việt này được đồng bộ cho phiên bản `0.9.0`.

Dùng tài liệu này để chẩn đoán lỗi trên năm Harness được hỗ trợ, xuất báo cáo chẩn đoán tương thích đã ẩn bí mật, so sánh `google-ai-plan` tích hợp của OpenCode với `antigravity/*` của Steward, nắm rõ ranh giới xác thực của nhà cung cấp, kiểm chứng hành vi quyền và hủy lượt, cũng như xem các giới hạn nền tảng hiện hành. Tài liệu cho `0.9.0`.

## Khắc phục sự cố nhanh

Bắt đầu từ model picker trong OpenCode, nguyên văn thông báo lỗi và các công cụ trong mục [Chẩn đoán và doctor](#chẩn-đoán-và-doctor).

| Triệu chứng hoặc lỗi | Nguyên nhân | Cách khắc phục |
|---|---|---|
| Provider chỉ liệt kê `nd-delegate` | Tài khoản đã xác thực phiên nhưng không quảng bá model cụ thể (nhãn **Auto / Account default**, ví dụ GitHub Copilot miễn phí `1.0.129`), hoặc chưa có danh mục lưu đệm hợp lệ do đăng xuất, phép dò lỗi/quá hạn, hay đã tắt khám phá. | Nếu hiển thị **Auto / Account default**, bạn có thể chọn dùng trực tiếp. Ngược lại, kiểm tra đăng nhập và tệp thực thi ACP, bảo đảm `HMOC_STEWARD_STARTUP_DISCOVERY` không đặt là `off`, rồi khởi động lại OpenCode. |
| Lỗi khởi chạy nêu đường dẫn đã kiểm | `harnesses.<id>.bin`, `DEVIN_BIN`, `AGY_ACP_BIN`, `CLAUDE_ACP_BIN` / `CLAUDE_CODE_ACP`, `CURSOR_AGENT_BIN` / `GROK_AGENT_BIN`, hoặc `COPILOT_ACP_BIN` trỏ tới tệp thiếu/không thực thi được, hoặc lệnh không nằm trên `PATH`. | Sửa hoặc bỏ ghi đè đó để ứng viên kế tiếp áp dụng. Ghi đè tường minh không rơi sang ứng viên khác. |
| Antigravity từ chối vì thiếu máy chủ ACP | Không có ghi đè tường minh, thiếu `agy` trên `PATH` và các vị trí chuẩn, và chưa cài bản dự phòng `agy_acp_server.par` (macOS) hoặc `agy_acp_server.exe` (Windows) `1.4.3` đã kiểm chứng. | Cài `agy` để chạy `agy acp` mặc định, cài bản dự phòng `1.4.3` đã kiểm chứng trên macOS/Windows, hoặc trỏ `AGY_ACP_BIN` / `harnesses.antigravity.bin` tới tệp ACP hợp lệ. |
| `Failure class: "auth"` hoặc `signed-out` | Phiên nhà cung cấp đã hết hạn hoặc lượt được giao gặp lỗi xác thực. | Đăng nhập qua công cụ nhà cung cấp (`devin auth login`, Antigravity CLI, `claude auth login`, `grok login` / `cursor-agent login`, GitHub Copilot OAuth) hoặc cấu hình thông tin xác thực theo Harness trong `/acp-harnesses` hoặc Desktop **Settings** > **ACP Harnesses**. |
| `Failure class: "quota"` | Tài khoản nhà cung cấp chạm hạn mức sử dụng hoặc thanh toán (được tách biệt khỏi lỗi đăng nhập để không xóa danh mục model đã lưu đệm). | Kiểm tra hạn mức tài khoản; cơ chế thử lại dừng ngay thay vì lặp. |
| Model bị báo không dùng được | ID không nằm trong danh mục đã công bố hoặc biến thể `#variant` không được model đó quảng bá. | Chọn `provider/model[#variant]` có trong danh mục, hoặc dùng `nd-delegate` để giữ mặc định ngoại lai. |
| Từ chối nạp plugin kèm tên tùy chọn | Tùy chọn sai cấu trúc, ghi đè bí danh xung đột, khóa có dạng thông tin xác thực đã biết hoặc khóa đã ngừng hỗ trợ (như khóa bỏ qua quyền hoặc khóa chọn model/thinking) trong `harnesses.<id>` (`models` và khóa mới chỉ phát cảnh báo rồi bỏ qua). | Xóa khóa vi phạm khỏi `opencode.json`. Việc chọn model và quyền thuộc về OpenCode. |
| `provider-collision` | Plugin khác đã đăng ký trước một trong các ID provider `devin`, `antigravity`, `claude-acp`, `cursor`, hoặc `github-copilot-acp` trong workspace này. | Steward cô lập và chỉ bỏ qua Harness bị trùng để các Harness còn lại vẫn hoạt động. Tắt plugin xung đột đó cho workspace, hoặc chạy `node bin/hmoc-steward-acp.mjs --diagnostics` từ thư mục đã clone và gửi báo cáo qua [biểu mẫu Compatibility Conflict](https://github.com/shynlee04/hmoc-steward-acp/issues/new?template=harness_compat_conflict.yml). |
| Phiên con dừng khi tiếp tục | Harness không hỗ trợ cả `session/load` lẫn `session/resume`, hoặc binding bị gián đoạn dưới tài khoản hiện hành (admission tạo phiên bị crash hoặc lượt chưa được xác nhận). | Với giới hạn gắn lại: mở phiên con mới. Với binding bị gián đoạn: tiếp tục dưới cùng tài khoản cho đến khi được đối chiếu, hoặc đổi tài khoản đang hoạt động để luân chuyển sang quỹ đạo mới được gieo. |

## Chẩn đoán và doctor

Dùng các công cụ chỉ đọc sau để kiểm tra môi trường mà không sửa tệp cấu hình, không bật đăng nhập nhà cung cấp và không gửi prompt ra ngoài:

- **Chẩn đoán CLI (`node bin/hmoc-steward-acp.mjs --diagnostics` hoặc `--diagnostics --json` từ thư mục đã clone):** Tự động ẩn thư mục người dùng, token và bí mật, phân biệt các trạng thái cục bộ bình thường (thiếu CLI, đã đăng xuất, hết hạn mức, người dùng từ chối) với xung đột tương thích host hoặc ACP thật, và chỉ tạo liên kết điền sẵn tới [biểu mẫu Compatibility Conflict](https://github.com/shynlee04/hmoc-steward-acp/issues/new?template=harness_compat_conflict.yml) khi phát hiện xung đột tương thích thật.
- **Công cụ `hmoc_steward_doctor` trong phiên:** Ưu tiên dùng trong phiên OpenCode đang mở khi bạn cần ngay báo cáo JSON đầy đủ đã ẩn bí mật (truyền `{}` cho mọi Harness hoạt động hoặc `{ "harness": "<id>" }` cho một Harness).
- **Lệnh `/acp-doctor [harness]` trong phiên:** Xuất một dòng tóm tắt ngắn gọn đã ẩn bí mật và đưa bản báo cáo Markdown đầy đủ vào ngữ cảnh phiên tổng hợp với `resume: false`. Lệnh này không tự kích hoạt model trả lời ngay và giao diện host có thể chỉ hiển thị dòng tóm tắt cho đến lượt tiếp theo; hãy chạy `hmoc_steward_doctor` hoặc `node bin/hmoc-steward-acp.mjs --diagnostics` khi cần xem ngay toàn bộ báo cáo.

## Google AI Ultra và Antigravity

Provider `google-ai-plan` tích hợp sẵn của OpenCode và provider Antigravity ACP (`antigravity/*`) của Steward là hai đường kết nối riêng biệt với cách cài đặt, cơ chế khám phá model và điều khoản dữ liệu khác nhau.

| Tiêu chí | `google-ai-plan` tích hợp trong OpenCode | Antigravity ACP (`antigravity/*`) qua Steward |
|---|---|---|
| **Cách kết nối** | Tích hợp trực tiếp trong OpenCode qua `/connect` (**Google AI Ultra plan** -> **Sign in with Google (AI Ultra)**), không cần cài plugin. | Chạy qua `hmoc-steward-acp` tới Antigravity CLI (`agy acp`) hoặc máy chủ ACP Antigravity cấu hình cục bộ (`AGY_ACP_BIN`, `harnesses.antigravity.bin`, hoặc bản dự phòng `1.4.3` đã kiểm chứng trên macOS/Windows). |
| **Gói tài khoản & trạng thái** | Được OpenCode ghi nhận là chương trình **thử nghiệm (pilot)** yêu cầu gói Google AI Ultra hợp lệ. Bao gồm hạn mức hằng tháng dùng chung giữa các model Gemini, tách biệt với hạn mức trong các ứng dụng Google khác. | Dùng xác thực Antigravity CLI hoặc ACP (`agy`, Google Workspace/doanh nghiệp hoặc Google Cloud `AGY_ADC_AUTH` khi được hỗ trợ, ACP `authenticate`, `/connect`, hoặc `GEMINI_API_KEY`). Gói đủ điều kiện phụ thuộc chính sách Antigravity hiện hành của Google. |
| **Model khả dụng** | Chỉ cung cấp nhóm model Gemini qua điểm cuối hạn mức theo người dùng của Google; chạy `/models` sau `/connect` để xem danh sách hiện tại. | Chỉ công bố các model và biến thể effort mà máy chủ Antigravity ACP cục bộ đã xác thực thực sự quảng bá (có thể gồm cả model ngoài Gemini khi tài khoản và máy chủ của bạn cung cấp). |
| **Quyền riêng tư & điều khoản dữ liệu** | Mọi yêu cầu tuân theo [Unpaid Services Terms](https://ai.google.dev/gemini-api/terms#unpaid-services) của Google: Google ghi lại prompt, mã nguồn, lời gọi công cụ và phản hồi để cải thiện model, bao gồm cả đánh giá thủ công bởi con người. OpenCode khuyến nghị dùng khóa Gemini API từ [Google AI Studio](https://aistudio.google.com/apikey) nếu bạn cần điều khoản dữ liệu trả phí của Google. | Tài khoản người dùng cá nhân trên Antigravity CLI cho phép Google thu thập và sử dụng dữ liệu Interactions theo [Điều khoản dịch vụ & sử dụng dữ liệu Antigravity CLI](https://github.com/google-antigravity/antigravity-cli/blob/main/README.md#terms-of-service--data-use) (xem mục [Liên kết pháp lý & quyền riêng tư](https://github.com/google-antigravity/antigravity-cli/blob/main/README.md#legal--privacy-links) trong README CLI chính thức) và [Chính sách quyền riêng tư của Google](https://policies.google.com/privacy) trừ khi bạn tắt (opt out) trong cài đặt Antigravity. Phiên doanh nghiệp, Google Workspace và Google Cloud (`AGY_ADC_AUTH`) áp dụng điều khoản tổ chức riêng. |

**Hướng dẫn chọn lựa:**

- Chọn `google-ai-plan` tích hợp của OpenCode khi bạn có gói Google AI Ultra hợp lệ, muốn dùng ngay không cần plugin, chỉ cần model Gemini và chấp nhận Unpaid Services Terms của Google (hoặc dùng khóa Gemini API nếu cần điều khoản dữ liệu trả phí).
- Chọn `antigravity/*` của Steward khi bạn muốn OpenCode điều khiển Antigravity CLI hoặc máy chủ ACP cục bộ, cần danh mục model và mức effort mà máy chủ Antigravity đã xác thực quảng bá, hoặc làm việc với tài khoản Workspace, doanh nghiệp hay Google Cloud qua Antigravity CLI. Trước khi gửi mã nguồn nhạy cảm, hãy kiểm tra điều khoản hiện hành và tùy chọn tắt thu thập dữ liệu trên tài khoản của bạn.

Steward và tài liệu này không cam kết thời hạn chương trình thử nghiệm, tính khả dụng trong tương lai, danh mục model cố định, ưu tiên hạn mức hay điều khoản dữ liệu giống nhau cho mọi gói tài khoản. Hãy kiểm tra tài liệu chính thức mới nhất tại:

- [OpenCode Providers (Google)](https://opencode.ai/docs/providers/#google)
- [Google Gemini API Unpaid Services Terms](https://ai.google.dev/gemini-api/terms#unpaid-services)
- [Google AI Ultra](https://ai.dev/ultra) · [Dùng gói Google AI trong ứng dụng khác](https://ai.dev/connect) · [Khóa API Google AI Studio](https://aistudio.google.com/apikey)
- [README Antigravity CLI chính thức](https://github.com/google-antigravity/antigravity-cli/blob/main/README.md) ([kho chính thức](https://github.com/google-antigravity/antigravity-cli)) · [Điều khoản dịch vụ & sử dụng dữ liệu Antigravity CLI](https://github.com/google-antigravity/antigravity-cli/blob/main/README.md#terms-of-service--data-use) · [Liên kết pháp lý & quyền riêng tư](https://github.com/google-antigravity/antigravity-cli/blob/main/README.md#legal--privacy-links)
- [Chính sách quyền riêng tư của Google](https://policies.google.com/privacy)

## Xác thực và ranh giới nhà cung cấp

- **Không trích xuất hay lưu thông tin xác thực.** Plugin không bao giờ đọc, trích xuất hay sao chép Keychain, SQLite, OAuth token hay email tài khoản của nhà cung cấp.
- **Không tự đăng nhập lúc khởi động.** Khám phá lúc khởi động không tự động gọi bắt tay ACP `authenticate`. Đăng nhập chỉ diễn ra qua CLI của nhà cung cấp (`devin auth login`, Antigravity CLI, `claude auth login`, `grok login` / `cursor-agent login`, Copilot OAuth) hoặc thao tác chủ động của bạn trong `/connect` hoặc `/acp-harnesses` (có xác minh không prompt trước khi ghi trạng thái đã đăng nhập).
- **Tách biệt danh mục theo phiên tài khoản.** Khi đổi tài khoản hoặc gặp lỗi xác thực, danh mục model lưu đệm trước đó cho Harness tương ứng bị vô hiệu hóa mà không lưu dữ liệu cá nhân, với các thư mục gốc cô lập theo từng tài khoản (bao gồm `GROK_HOME` và `APPDATA`/`LOCALAPPDATA` trên Windows).
- **Tùy chọn không phải kho bí mật.** Không đặt token hay mật khẩu vào `opencode.json`. Quá trình nạp plugin từ chối đóng an toàn các khóa có dạng thông tin xác thực đã biết kèm tên khóa; luôn giữ thông tin nhạy cảm trong cấu hình biến môi trường theo phạm vi Harness.

## Quyền

- **Yêu cầu ngoại lai thành yêu cầu của host.** Mọi yêu cầu `session/request_permission` (kể cả từ subagent nội bộ của Harness) đi qua pipeline quyền của OpenCode, nơi `deny` tường minh luôn thắng và các mốc bảo vệ bí mật (`.env`, `.ssh`, `.aws`, và kho xác thực) luôn được bảo vệ kể cả dưới các quy tắc cho phép rộng.
- **Lưu `Allow always` theo dự án trong OpenCode.** Chọn **Allow always** lưu trực tiếp vào kho quyền theo dự án của OpenCode cho lệnh shell đơn sạch (lưu đúng lệnh nguyên văn, không tự mở rộng wildcard) và origin web sạch (`https://host/*`) khi thiết lập save/auto của OpenCode cho phép. Lệnh shell ghép và yêu cầu đang stream dở chỉ duyệt từng lần; các toán hạng không an toàn (như đường dẫn tilde-user, URL chứa thông tin xác thực hoặc bí danh đường dẫn xung đột) bị từ chối ngay lập tức.
- **Không có công tắc bỏ qua quyền ở mức plugin.** Các khóa từng cấu hình bộ phê duyệt hoặc tự động chấp thuận sẽ làm plugin từ chối nạp.
- **Phạm vi deny đã lưu.** Từ chối thường mặc định chỉ có hiệu lực một lần (`granularDenyPolicy: "explicit-only"`); đặt `"granularDenyPolicy": "persist-plain-reject"` trong `opencode.json` nếu muốn tự lưu. Xóa một deny đã lưu chỉ gỡ đúng quy tắc đó; **Clear all denies** tuân theo phạm vi đang chọn trong TUI/GUI: ở phạm vi toàn cục, lệnh gỡ mọi deny đã lưu của Harness trên mọi dự án và tài khoản; ở phạm vi dự án, lệnh chỉ gỡ deny đã lưu của dự án đó cho Harness (trên mọi tài khoản). Từ chối cổng thư mục ngoài một lần không tạo deny đã lưu.
- **Harness giữ chính sách công cụ gốc.** Phiên không bị giới hạn (kể cả bộ quy tắc `.env` mặc định của OpenCode) tiếp tục chạy theo chính sách toàn cục cộng dự án của tệp thực thi đã chọn tại thư mục làm việc.
- **Thực thi hoặc từ chối giới hạn.** Giới hạn năng lực do host cấu hình được kiểm soát trước tác vụ ngoại lai hoặc từ chối trước khi gửi prompt.
- **CodeMode yêu cầu đủ cả hai cổng.** Thao tác bên trong `execute` cần cả quyền `execute` ngoài cùng của host và quyền của công cụ lá; chấp thuận một thẻ quyền ngoại lai không tự mở khóa hai cổng đó.

## Hủy lượt, khởi động lại và khôi phục

- **Hủy lượt.** Hủy lượt đang chạy gửi `session/cancel` tới phiên ngoại lai và chờ tất toán trước khi giải phóng khóa lượt.
- **Tất toán công cụ trung thực.** Lời gọi công cụ còn mở khi kết thúc lượt sẽ tất toán với lỗi thiếu kết quả kết thúc rõ ràng; Steward không tạo kết quả hay khối suy luận giả.
- **Binding bền vững và chống gửi trùng.** Binding phiên con lưu theo `sessionID` OpenCode. Khi gắn lại qua `session/load`, hệ thống đối chiếu lịch sử phát lại để prompt đã vọng không bị gửi lại lần hai.
- **Khôi phục trên cùng quỹ đạo.** Kết nối lại cùng tài khoản luôn tiếp tục trên đúng quỹ đạo ngoại lai. Đổi tài khoản đang hoạt động là ngoại lệ có chủ đích: luân chuyển sang quỹ đạo mới được gieo từ lịch sử dưới tài khoản mới, lưu hồ sơ binding cũ và không bao giờ gửi prompt lại vào quỹ đạo cũ. Lượt cũ vẫn đang chạy sẽ hoàn tất trước; binding cùng tài khoản bị gián đoạn tạm dừng kèm tên.

## Giới hạn nền tảng và Harness

- **Harness đang hoạt động.** Devin (`devin`), Antigravity (`antigravity`), Claude Agent ACP (`claude-acp`), Cursor / Grok Build (`cursor`, alias cấu hình `grok-build` và `grok`), và GitHub Copilot (`github-copilot`, provider ID `github-copilot-acp`). Các namespace cũ hoặc chưa cấu hình bị từ chối kèm tên.
- **Đầu vào prompt chỉ hỗ trợ văn bản.** Steward hiện chỉ truyền khối prompt dạng văn bản xuyên suốt tới phiên ACP ngoại lai; các khối đính kèm hình ảnh và âm thanh chưa được truyền tải trong bản phát hành này.
- **Hỗ trợ đa hệ điều hành (macOS, Linux, WSL, Windows).** Cơ chế tìm tệp thực thi, shim PowerShell `.ps1`, tệp thực thi host trong WSL, giải nén giới hạn `.tar.gz` và `.zip`, cùng dọn dẹp cây tiến trình hỗ trợ `darwin-{arm64,x64}`, `linux-{x64,arm64}` (gồm WSL) và `win32-{x64,arm64}`.
- **Thứ tự khởi chạy Antigravity và giới hạn Linux `1.5.2`.** Steward phân giải `AGY_ACP_BIN`, rồi `harnesses.antigravity.bin`, rồi `agy` trên `PATH` hoặc vị trí chuẩn (`~/.local/bin/agy`, Windows tương đương, chạy `agy acp`), và chỉ dự phòng về bản quản lý `1.4.3` (`agy_acp_server.par` trên macOS arm64/x64; `agy_acp_server.exe` trên Windows arm64/x64) khi thiếu `agy`. Trên Linux, gói `1.5.2` chỉ có SHA-256 ở mức archive mà chưa có bảng kiểm chứng từng thành phần, nên không tự dự phòng; hãy cấu hình tường minh `agy acp`, `AGY_ACP_BIN`, hoặc `harnesses.antigravity.bin`.
- **Danh tính tách biệt giữa `agy acp` và `agy_acp_server.par`.** CLI `agy acp` và bản quản lý `1.4.3` `agy_acp_server.par` giữ danh tính và danh mục riêng. Bằng chứng của bản này không bao giờ suy sang bản kia: luồng đăng nhập của máy chủ quản lý chỉ được bao phủ ở mức tạo lệnh (chưa có biên nhận đăng nhập trên host đã cài), và bằng chứng phiên của `agy` độc lập không nói gì về artifact quản lý.
- **Mức hiển thị phiên con nội bộ của Claude ACP.** Phiên con Agent/Task của Claude tương quan qua chiếu chung, nhưng tính liên tục sau khởi động lại và mức hiển thị trên Desktop của phiên con do vendor tạo chỉ được bao phủ bởi fixture và chưa vững bằng các tuyến dẫn đầu (Devin, Antigravity). Thiếu thẻ phiên con Claude sau khởi động lại là khoảng trống bằng chứng đã biết, không phải bằng chứng không có phiên con nào chạy.
- **Giao diện quản lý và đồng bộ `/connect`.** OpenCode sở hữu giao diện phiên, model picker và luồng đa tài khoản `/connect`. TUI `/acp-harnesses` (`steward.acp.harnesses`, alias `/harnesses`, `/acp`, tương thích OpenCode V2 `>=2.1.4 <3`) và Desktop/Web Psychoscript **Settings** > **ACP Harnesses** (`gui/plugin.toml`, contract `1.22`, yêu cầu OpenCode `>= 2.6.0`) đồng bộ với `/connect` trong khi hiển thị trạng thái sức khỏe, đường dẫn ghi đè, chế độ bridge, `runtimeVariant` và biến môi trường theo Harness.
- **Nâng cấp từ `<= 0.8.1` (di chuyển ID plugin & chuyển đổi KV).** ID plugin thống nhất `hmoc-steward-acp` tự sao chép một lần các tệp thường còn thiếu từ `<dataDir>/hivemind-steward-oc-devin/` (`provider-secrets.json`, `accounts/`, `antigravity-acp/`, `owned-processes/`) với quyền riêng tư `0700`/`0600`, giữ nguyên thư mục cũ, bảo vệ cả hai gốc dữ liệu và vẫn tôn trọng bộ chọn tắt `"-hivemind-steward-oc-devin"` kèm cảnh báo ngừng khuyến nghị. Tùy chọn khai báo `opencode.json(c)` và tài khoản `/connect` của OpenCode được giữ tự động; vì OpenCode phân tách KV plugin theo ID, trạng thái chỉ nằm trong KV (binding phiên trước `0.9.0`, danh mục lưu đệm, ghi đè chỉ lưu trên giao diện `/acp-harnesses`, deny chi tiết đã lưu và chỉ mục tài khoản cục bộ trong KV) khởi tạo sạch dưới `hmoc-steward-acp`.
- **Công cụ `subagent` tích hợp.** Ủy quyền phiên con dùng công cụ `subagent` của OpenCode với `devin-delegate`, `antigravity-delegate`, `claude-acp-delegate`, `cursor-delegate`, hoặc `github-copilot-delegate`.
- **Phân phối từ GitHub và kho mã nguồn.** Cài đặt gói từ GitHub (thẻ `v0.9.0` tại [github.com/shynlee04/hmoc-steward-acp](https://github.com/shynlee04/hmoc-steward-acp); xem [Hướng dẫn bắt đầu nhanh](./quickstart.vi.md)). Kho công khai phân phối mã nguồn sạch, bộ kiểm thử gốc, CI và tài liệu người dùng cuối, và không tiếp nhận pull request từ bên ngoài.

## Tài liệu liên quan và báo cáo bảo mật

- Cài đặt, điều kiện tiên quyết và lưu ý bảo mật `opencode/big-pickle`: [Hướng dẫn bắt đầu nhanh](./quickstart.vi.md) ([English](./quickstart.md))
- Khám phá khởi động, chọn model, phiên con và quyền: [Hướng dẫn vận hành](./operations.vi.md) ([English](./operations.md))
- Quy trình cài đặt nhờ trợ lý AI: [Hướng dẫn cài đặt nhờ trợ lý AI](./agent-install.vi.md) ([English](./agent-install.md))
- Báo cáo lỗ hổng bảo mật và mô hình mối đe dọa: [SECURITY.md](../SECURITY.md)
- Tổng quan và nhật ký thay đổi: [README](./README.vi.md) · [Changelog](../CHANGELOG.md)
