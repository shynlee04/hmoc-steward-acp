# Tham chiếu hỗ trợ và an toàn (Support & Safety)

> [!WARNING]
> **Unmaintained Vietnamese snapshot.** The English document at
> [support.md](./support.md) is canonical. This page is a frozen Vietnamese
> snapshot and is not kept in sync. Bản tiếng Anh là bản chuẩn; trang tiếng Việt
> này không được cập nhật đồng bộ.

Tài liệu này mô tả những gì cần kiểm khi một Harness không chạy, thông tin xác thực nằm ở đâu, yêu cầu quyền được trung gian thế nào, hủy lượt và khởi động lại bảo đảm điều gì, và các giới hạn nền tảng còn áp dụng.

---

## 1. Chẩn đoán một lỗi

Bắt đầu từ model picker và nguyên văn thông báo lỗi. Plugin chỉ công bố dòng từ bằng chứng đã kiểm chứng, nên một danh mục trống là sự thật về phép dò, không phải lý do để đoán id model.

| Triệu chứng hoặc lỗi | Nguyên nhân | Cách khắc phục |
|---|---|---|
| Một provider chỉ liệt kê `nd-delegate` | Chưa có tài liệu `catalog-evidence/<harnessId>` hợp lệ: Harness bị ghi là đã đăng xuất, khám phá lúc khởi động thất bại hoặc quá hạn, hoặc khám phá bị tắt. | Kiểm lại đăng nhập của nhà cung cấp và việc tệp thực thi ACP phân giải được, rồi khởi động lại tiến trình host để khám phá chạy lúc plugin nạp. Kiểm tra `HMOC_STEWARD_STARTUP_DISCOVERY` không bị đặt thành `off`. |
| Lỗi khởi chạy nêu đường dẫn đã kiểm | `harnesses.<id>.bin`, `DEVIN_BIN` hoặc `AGY_ACP_BIN` nêu tệp thiếu hay không có quyền thực thi, hoặc tên lệnh trần không có trên `PATH`. Ứng viên được chọn không bao giờ rơi sang nguồn khác. | Sửa giá trị đó, hoặc bỏ đặt để ứng viên kế tiếp áp dụng. |
| Antigravity từ chối vì không có máy chủ ACP | CLI `agy` đã cài, nhưng máy chủ ACP là một artifact riêng. | Trỏ `AGY_ACP_BIN` hoặc `harnesses.antigravity.bin` tới `agy_acp_server.par` (macOS) hoặc `agy_acp_server.exe` (Windows). CLI không bao giờ được thay thế. |
| `Failure class: "auth"` hoặc trạng thái `signed-out` | Phiên của nhà cung cấp hết hạn, hoặc một lượt được giao quan sát lỗi xác thực. | Đăng nhập bằng công cụ của chính nhà cung cấp: `devin auth login` cho Devin, đăng nhập riêng của Antigravity CLI cho Antigravity. Plugin không bao giờ tự gọi bắt tay `authenticate` của ACP. |
| `Failure class: "quota"` | Tài khoản nhà cung cấp chạm hạn mức sử dụng hoặc thanh toán. | Kiểm hạn mức tài khoản. Cơ chế thử lại dừng ngay thay vì lặp. |
| Model bị báo không dùng được | Id không có trong danh mục đã công bố của provider đó, hoặc biến thể không được quảng bá cho model đó. | Chọn model hoặc biến thể đã công bố, hoặc dùng `nd-delegate` để giữ mặc định của phiên ngoại lai. |
| Plugin từ chối nạp kèm tên một tuỳ chọn | Tuỳ chọn sai định dạng, hoặc một khoá bên trong `harnesses.<id>` ngoài `bin` hoặc `bridge`. | Gỡ khoá đó. Chọn model thuộc về OpenCode, và thông báo lỗi nêu đúng đường dẫn tuỳ chọn vi phạm. |
| `provider-collision` | Plugin khác đã sở hữu provider id `devin` hoặc `antigravity` trong workspace này. | Tắt plugin kia cho workspace đó. Steward từ chối thay thế nó hoặc gắn hook lên nó. |
| Phiên con dừng khi tiếp tục | Harness không quảng bá `session/load`, hoặc phiên ngoại lai đã gắn kết nằm ở tài khoản hay store khác. | Tiếp tục trên đúng tài khoản đã tạo phiên đó, hoặc tạo phiên con mới. Nối lại khác tài khoản bị từ chối kèm tên thay vì âm thầm thay thế. |

---

## 2. Xác thực và ranh giới của nhà cung cấp

Plugin giữ ranh giới nghiêm ngặt: chỉ xác thực qua nhà cung cấp.

- **Không trích xuất hay lưu trữ thông tin xác thực.** Plugin không bao giờ đọc, trích xuất, nhập hay lưu dữ liệu Keychain, cơ sở dữ liệu SQLite, token OAuth, khoá API hay email tài khoản. Trạng thái xác thực nằm trong kho của chính nhà cung cấp.
- **Không đăng nhập thay bạn.** Một lượt được giao không bao giờ gọi bắt tay `authenticate` của ACP. Việc đăng nhập thuộc về `devin auth login` và đăng nhập riêng của Antigravity CLI.
- **`authEpoch` không lộ danh tính.** Với Harness có đăng nhập do plugin theo dõi, một lỗi xác thực sẽ tăng bộ đếm thế hệ và ghi trạng thái đăng xuất. Bằng chứng danh mục mang epoch cũ ngừng được công bố; nó không bao giờ được dùng lại như thể tài khoản vẫn như cũ.
- **Tuỳ chọn không phải kho bí mật.** Đừng bao giờ đặt thông tin xác thực trong tuỳ chọn plugin hay prompt. Bộ phân tích từ chối các tên khoá có dạng thông tin xác thực đã biết, nhưng đó không phải phát hiện mọi bí mật có thể có.

---

## 3. Quyền

- **Yêu cầu ngoại lai là yêu cầu của host.** Một `session/request_permission` từ Harness được xác nhận qua pipeline quyền của OpenCode. Rule đã cấu hình, phán quyết đã lưu và `deny` tường minh giữ nguyên ý nghĩa, và `deny` là quyết định cuối.
- **Không có authorizer ở mức plugin.** Không có chính sách quyền theo Harness, không có tuỳ chọn phê duyệt và không có bước chấp thuận. Khoá từng chọn những thứ đó sẽ làm hỏng lần nạp.
- **Harness giữ chính sách công cụ của chính nó.** Một cuộc hội thoại mới không bị giới hạn chạy dưới rule toàn cục cộng dự án của tệp thực thi đã chọn, đọc từ thư mục làm việc của phiên. Steward không ghi mode quyền nào lúc bắt đầu hay lúc nối lại.
- **Giới hạn được thực thi trước hiệu ứng.** Một giới hạn tường minh của host được thực thi trước hành động ngoại lai, hoặc bị từ chối trước khi câu lệnh được gửi.
- **CodeMode cần cả hai cổng.** Một lời gọi bên trong `execute` cần quyền `execute` bên ngoài của host và quyền của đúng hành động công cụ lá. Cho phép một thẻ quyền ngoại lai không cấp cổng nào trong hai cổng đó.

---

## 4. Hủy, khởi động lại và khôi phục

- **Hủy.** Kích hoạt hủy một lượt sẽ gửi `session/cancel` tới phiên ngoại lai đang gắn kết và chờ tất toán trước khi giải phóng quyền sở hữu. Một lượt không bao giờ tất toán sẽ được báo, không bị bỏ im lặng.
- **Tất toán công cụ trung thực.** Một lời gọi công cụ ngoại lai còn mở khi lượt kết thúc sẽ tất toán với lỗi thiếu trạng thái kết thúc rõ ràng. Plugin không tạo kết quả thành công giả, và không phát suy luận giả cho Harness không gửi khối suy luận nào.
- **Binding.** Mỗi phiên con ghi binding dưới chính id phiên của nó. Tiếp tục phiên con sẽ nối lại qua `session/load` và đối chiếu lịch sử phát lại; bản vọng câu lệnh khớp chứng minh lượt đã được nhận, nên câu lệnh không bị gửi hai lần.
- **Không gửi trùng câu lệnh khi nối lại.** Cơ chế khôi phục tiếp tục trên đúng hành trình ngoại lai thay vì mở phiên thay thế.

---

## 5. Giới hạn nền tảng và Harness

- **Harness được đăng ký.** Devin (`devin`) và Antigravity (`antigravity`). Không Harness nào khác đăng ký provider, agent hay dòng model trong bản dựng này, và namespace provider đã ngừng bị từ chối kèm tên.
- **Artifact Antigravity được quản lý.** Máy chủ ACP được ghim là `1.4.3`, phát hành dạng `agy_acp_server.par` cho macOS arm64/x64 và `agy_acp_server.exe` cho Windows arm64/x64. Các dòng Linux không có digest đã đo, nên không có bản cài được quản lý ở đó; đường dẫn tường minh tự nó không chứng minh tương thích nền tảng.
- **`agy` là công cụ đồng hành, không phải máy chủ.** Antigravity CLI có điểm vào ACP riêng (`agy acp`), tách biệt với artifact `agy_acp_server.par` được quản lý. Chỉ máy chủ ACP đã cấu hình phục vụ các lượt được giao.
- **Không thêm giao diện người dùng.** Bản dựng này không đăng ký trang TUI hay lệnh slash. OpenCode sở hữu giao diện phiên, model picker và danh sách phiên.
- **Công cụ tích hợp là nơi giao việc.** Giao việc cho phiên con dùng chính công cụ `subagent` của OpenCode với `agent: "devin-delegate"` hoặc `agent: "antigravity-delegate"`. Plugin thêm agent và model; nó không thêm công cụ giao việc thứ hai.
- **Kênh cài đặt.** Gói cài từ npm. Kho công khai là tài liệu, không phải kênh cài đặt.

---

## 6. Tài liệu liên quan và báo cáo bảo mật

- Cài đặt, lượt Harness đầu tiên và hướng dẫn quyền riêng tư của model miễn phí: [Hướng dẫn bắt đầu nhanh](./quickstart.vi.md) ([English](./quickstart.md))
- Khám phá lúc khởi động, chọn model, phiên con và quyền: [Hướng dẫn vận hành](./operations.vi.md) ([English](./operations.md))
- Báo cáo lỗ hổng bảo mật và mô hình mối đe dọa: [SECURITY.md](../SECURITY.md)
- Tổng quan dự án, lộ trình, bảng thuật ngữ và nhật ký thay đổi: [README.md](../README.md), [PROJECT.md](../PROJECT.md), [ROADMAP.md](../ROADMAP.md), [GLOSSARY.md](../GLOSSARY.md), [CHANGELOG.md](../CHANGELOG.md)
