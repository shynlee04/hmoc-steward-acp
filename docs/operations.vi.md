# Hướng dẫn vận hành (Operations)

> [!WARNING]
> **Unmaintained Vietnamese snapshot.** The English document at
> [operations.md](./operations.md) is canonical. This page is a frozen Vietnamese
> snapshot and is not kept in sync. Bản tiếng Anh là bản chuẩn; trang tiếng Việt
> này không được cập nhật đồng bộ.

Tài liệu này mô tả cách plugin hoạt động trong lúc bạn làm việc: những gì được đăng ký khi nạp, cách chọn model và effort luôn trung thực, cách phiên con tiếp tục và hủy, ai sở hữu quyền, và điều gì sống sót qua một lần khởi động lại.

---

## 1. Những gì được đăng ký khi plugin nạp

`setupDelegation` tiếp nhận host trước. Nó từ chối đăng ký khi thiếu một hợp đồng host bắt buộc — `provider.transform`, `provider.reload`, `agent.transform`, `aisdk.hook`, `session.hook`, `session.get`, `session.prompt`, `permission.assert`, `storage.get`, `storage.set`, `event.subscribe` hoặc `tool.hook` — và lỗi nêu đúng hợp đồng còn thiếu.

Sau đó, với mỗi Harness trong hai Harness:

- Một provider mang tên Harness: `devin` và `antigravity`. Mỗi provider công bố dòng Foreign-default route cùng các dòng model mà bằng chứng danh mục đúng phạm vi của nó chứng minh.
- Một agent vai trò subagent: `devin-delegate` và `antigravity-delegate`, gắn với model sentinel của provider đó.
- Một language hook, để yêu cầu của host cho provider đó được phục vụ bởi phiên ACP ngoại lai thay vì model của host.
- Các session hook cho yêu cầu model, quyết định thử lại, chiếu ngữ cảnh, compaction và phân giải model.
- Một guard `execute.before` trên công cụ `subagent` tích hợp, từ chối namespace provider đã ngừng và nêu tên thay thế chuẩn.

Bản dựng này không đăng ký trang TUI, lệnh slash, bước init, công cụ doctor hay công cụ ủy quyền tùy biến nào. Model và danh mục provider hiện có trong host chính là trạng thái; không cần cấu hình hay kiểm tra gì trước.

---

## 2. Chọn model và effort

Một lựa chọn là `provider/model[#variant]`. Tiền tố provider là id Harness; id model là id của chính nhà cung cấp, không bao giờ là alias được mã hoá lại.

- **Dòng được công bố đến từ bằng chứng.** Khám phá lúc khởi động mở một `session/new` cho mỗi Harness đã đăng nhập, gửi không khung `session/prompt` nào, và ghi `catalog-evidence/<harnessId>` khi máy chủ mang danh mục model thật. Dòng chỉ xuất hiện từ một tài liệu đã kiểm chứng và đóng dấu phạm vi.
- **Dấu phạm vi được kiểm ở mọi lần chiếu.** Tài liệu được đóng dấu `(harness, acpBinary, authEpoch, cwd, observedAt)`; danh mục provider đọc lăng kính `(harness, acpBinary, authEpoch)`, nên tệp thực thi đổi, xác thực đổi hay byte cũ sẽ rút dòng thay vì công bố chúng.
- **Effort là biến thể, không phải thiết lập riêng.** Khi một model được quảng bá có các lựa chọn effort, chúng được công bố thành biến thể, và `devin/<model>#<effort>` chọn một biến thể. Không có khoá thinking ở mức plugin.
- **Foreign-default route không phải model của nhà cung cấp.** `nd-delegate` để chính phiên ngoại lai chọn và không khẳng định id model, effort hay năng lực nào. Khi không có bằng chứng dùng được, nó là dòng duy nhất mà một provider công bố.

Đặt `HMOC_STEWARD_STARTUP_DISCOVERY=off` để bỏ qua khám phá cho một tiến trình. Phép dò bị bỏ qua hoặc thất bại không công bố dòng mới; nó không bao giờ rơi về một danh mục phỏng đoán.

---

## 3. Phiên con, tiếp tục và hủy

- **Bắt đầu phiên con.** Công cụ `subagent` tích hợp với `agent: "devin-delegate"` hoặc `agent: "antigravity-delegate"` tạo một phiên con OpenCode thật. Truyền `model` để ghim một model đã công bố; bỏ trống để giữ mặc định của phiên ngoại lai.
- **Foreground và background.** `background: false` chạy đến khi xong và trả phản hồi cuối của phiên con. `background: true` trả về ngay kèm `sessionID`, và host báo cho phiên cha khi phiên con xong. Các phiên con độc lập có thể chạy chồng lấp ở cả hai chế độ.
- **Tiếp tục.** Truyền `sessionID` của phiên con để tiếp tục đúng cuộc hội thoại đó. Trình điều khiển nối lại phiên ngoại lai đã gắn kết bằng `session/load` khi Harness quảng bá năng lực đó; nếu không, nó báo binding đang tạm dừng thay vì tự tạo phiên thứ hai.
- **Hủy.** Kích hoạt hủy lượt của phiên cha sẽ gửi `session/cancel` tới phiên ngoại lai đang gắn kết và chờ lượt tất toán trước khi giải phóng quyền sở hữu. Một lượt tất toán không bao giờ đến sẽ được báo, không bị che.
- **Lời gọi subagent của agent ngoại lai.** Khi agent ngoại lai chạy subagent nội bộ của nó, plugin tạo một phiên con OpenCode thật dưới phiên được giao để lời gọi hiện ra trong cây phiên chuẩn.

---

## 4. Quyền và chính sách của host

- **Luật của bạn quyết định.** Một yêu cầu `session/request_permission` từ agent ngoại lai được xác nhận qua pipeline quyền của host. Rule đã cấu hình, phán quyết đã lưu và một `deny` tường minh giữ nguyên ý nghĩa; `deny` tường minh luôn thắng.
- **Plugin không thêm nút quyền nào.** Không có authorizer theo Harness, không có tuỳ chọn phê duyệt và không có consent envelope. Khoá từng chọn những thứ đó sẽ làm plugin từ chối nạp kèm tên.
- **Harness sở hữu chính sách công cụ của nó.** Một cuộc hội thoại mới không bị giới hạn giữ chính sách toàn cục cộng dự án của tệp thực thi đã chọn, đọc từ thư mục làm việc của phiên. Steward không ghi mode quyền nào lúc bắt đầu hay lúc nối lại.
- **Giới hạn tường minh của host được thực thi hoặc bị từ chối.** Khi bạn giới hạn một năng lực, plugin thực thi trước hiệu ứng ngoại lai, hoặc từ chối trước khi gửi câu lệnh. Nó không bao giờ coi chính sách của nhà cung cấp là bằng chứng cho một ý định nó không kiểm chứng được.
- **Kết quả công cụ được ghi đúng như Harness báo.** Một lời gọi công cụ ngoại lai còn mở khi lượt kết thúc sẽ tất toán với lỗi thiếu trạng thái kết thúc rõ ràng; plugin không tạo kết quả thành công giả hay suy luận giả.

---

## 5. Lịch sử, compaction và khởi động lại

- **Bản ghi hội thoại thuộc host.** Tin nhắn, phần công cụ và diff nằm trong phiên OpenCode. Plugin chiếu ngữ cảnh của host vào câu lệnh ngoại lai để agent ngoại lai thấy cùng cuộc hội thoại, gồm cả văn bản hệ thống và các dòng skill.
- **Compaction nằm ở host.** Khi OpenCode compact một phiên, plugin gấp cửa sổ thành checkpoint để phiên ngoại lai dùng được, nhờ đó lịch sử đã compact không bị bỏ im lặng.
- **Binding sống qua lần khởi động lại.** Binding của phiên con được lưu dưới chính id phiên đó. Tiếp tục phiên con sau khi khởi động lại sẽ nối lại đúng cuộc hội thoại ngoại lai; lệch store hoặc lệch tài khoản bị từ chối kèm lỗi có tên thay vì mở phiên thay thế.
- **Dấu phạm vi là bộ nhớ đệm duy nhất.** Các dòng danh mục đi kèm một tài liệu kiểu `CatalogEvidence`; không có gì khác về phiên ngoại lai được lưu như sự thật.

---

## 6. Tuỳ chọn tệp thực thi và bridge

Có hai tuỳ chọn cho mỗi Harness, đều không bắt buộc:

| Tuỳ chọn | Tác dụng |
|---|---|
| `harnesses.devin.bin` | Điểm vào ACP của Devin. Ưu tiên hơn `DEVIN_BIN`; tên lệnh trần phân giải trên `PATH`. |
| `harnesses.antigravity.bin` | Máy chủ ACP Antigravity. `AGY_ACP_BIN` ưu tiên hơn nó, và bản cài được quản lý là ứng viên cuối. |
| `harnesses.<id>.bridge` | Boolean nghiêm ngặt, mặc định `false`. Bật grant gọi ngược mô tả bên dưới. |

- Một ứng viên được chọn mà không phân giải được sẽ lỗi một mình; plugin không bao giờ rơi sang nguồn khác.
- `bridge: true` cho phiên của Harness đó gọi ngược vào OpenCode qua công cụ `execute` với đúng hai năng lực, `delegate` và `child_status`. Grant được cấp lúc tạo binding và đóng băng, nên bật tắt chỉ ảnh hưởng binding mới và không bao giờ ghi lại bản ghi đã lưu.
- Khoá tuỳ chọn lạ ở cấp cao nhất được chấp nhận. Khoá lạ bên trong `harnesses.<id>` làm plugin từ chối nạp kèm tên.

---

## 7. Tài liệu liên quan

- Cài đặt, lượt Harness đầu tiên và lưu ý quyền riêng tư của `opencode/big-pickle`: [Hướng dẫn bắt đầu nhanh](./quickstart.vi.md) ([English](./quickstart.md))
- Lỗi, xác thực, khôi phục và giới hạn nền tảng: [Tham chiếu hỗ trợ và an toàn](./support.vi.md) ([English](./support.md))
- Tổng quan kho mã, bảng thuật ngữ và chính sách bảo mật: [README.md](../README.md), [PROJECT.md](../PROJECT.md), [ROADMAP.md](../ROADMAP.md), [GLOSSARY.md](../GLOSSARY.md), [SECURITY.md](../SECURITY.md)
