# Hướng dẫn bắt đầu nhanh (Quickstart)

> [!WARNING]
> **Unmaintained Vietnamese snapshot.** The English document at
> [quickstart.md](./quickstart.md) is canonical. This page is a frozen Vietnamese
> snapshot and is not kept in sync. Bản tiếng Anh là bản chuẩn; trang tiếng Việt
> này không được cập nhật đồng bộ.

Tài liệu này đưa bạn từ một bản cài OpenCode V2 đến lượt Harness đầu tiên với `hmoc-steward-acp`: chọn model Devin hoặc Antigravity, rồi giao một tác vụ cho nó.

---

## 1. Kiểm tra điều kiện tiên quyết theo từng Harness

Bạn cần host OpenCode V2 cung cấp đúng plugin API mà gói này dùng. `opencode --version` phải nằm trong khoảng peer `@opencode/plugin` `>=2.1.4 <3`; baseline phát triển là OpenCode `2.4.2`. Plugin từ chối đăng ký khi thiếu một hợp đồng host bắt buộc, và lỗi nêu đúng hợp đồng còn thiếu.

Bạn có thể chỉ dùng Devin, chỉ dùng Antigravity, hoặc cả hai. Mỗi Harness có một `acpBinary` (máy chủ ACP stdio phục vụ các lượt model) và, tách biệt, một `cliCompanion` tùy chọn (CLI dòng lệnh của nhà cung cấp):

| Harness | Provider ID | `acpBinary` bắt buộc | `cliCompanion` tùy chọn | Xác thực |
|---|---|---|---|---|
| **Devin** | `devin` | `devin` trên `PATH` (hoặc `DEVIN_BIN` / `harnesses.devin.bin`); chạy dưới dạng `devin acp` | Cùng CLI đó | `devin auth login` |
| **Antigravity** | `antigravity` | Máy chủ ACP chính thức `1.4.3`: `agy_acp_server.par` trên macOS, `agy_acp_server.exe` trên Windows; phân giải từ `AGY_ACP_BIN`, `harnesses.antigravity.bin`, hoặc bản cài được quản lý | `agy`, chỉ dùng cho công việc CLI | Luồng `authenticate` của chính máy chủ ACP; plugin không tự đăng nhập |

Quy tắc phân giải tệp thực thi:

- Thiết lập chỉ dùng Antigravity vẫn chạy được mà không cần cài CLI `devin`.
- Antigravity theo dõi `acpBinary` và `cliCompanion` riêng biệt. CLI `agy` độc lập không bao giờ được dùng làm phương án dự phòng cho máy chủ ACP.
- Ghi đè tường minh phải nêu một tệp thực thi đang tồn tại, hoặc một tên lệnh phân giải được trên `PATH`. Ứng viên được chọn mà không phân giải được sẽ lỗi một mình; plugin không rơi sang ứng viên khác.

---

## 2. Cài đặt hmoc-steward-acp

Tài liệu cho `0.7.0`. Cài qua OpenCode. Lệnh này thêm plugin ở phạm vi toàn cục:

```bash
opencode plugin add hmoc-steward-acp@0.7.0
```

Muốn chỉ dùng trong một dự án, thêm `"hmoc-steward-acp@0.7.0"` vào mảng `plugins` trong `<repo>/opencode.json` thay vì chạy lệnh trên. Cấu hình toàn cục nằm tại `~/.config/opencode/opencode.json`. Giữ nguyên plugin và thiết lập khác, và khi nâng cấp hãy thay mục cũ thay vì thêm bản trùng.

---

## 3. Lần chạy đầu với model miễn phí opencode/big-pickle

Nếu bạn mới dùng OpenCode V2 và chưa kết nối nhà cung cấp model trả phí, bạn vẫn có thể điều khiển phiên chính bằng model miễn phí không cần đăng nhập của OpenCode (`opencode/big-pickle`) và giao các lượt con cho model của Harness.

> [!IMPORTANT]
> **Thông báo quyền riêng tư cho điểm cuối `opencode/big-pickle` miễn phí:** Nội dung câu lệnh, ngữ cảnh tệp và phản hồi gửi qua model miễn phí `opencode/big-pickle` có thể được nhà cung cấp ghi nhật ký và lưu giữ để đánh giá hoặc huấn luyện model. Tuyệt đối **không** gửi mã nguồn bí mật, tài sản độc quyền, dữ liệu nhạy cảm của khách hàng hoặc thông tin xác thực khi đang dùng `opencode/big-pickle`. Hãy chuyển model của OpenCode host sang nhà cung cấp riêng tư hoặc gói doanh nghiệp trước khi làm việc với kho mã nhạy cảm.

---

## 4. Chọn model của Harness

Khi plugin nạp, và trước câu lệnh model đầu tiên, plugin chạy khám phá danh mục lúc khởi động có giới hạn cho từng Harness: một `session/new`, không khung `session/prompt` nào, không tác vụ và không đăng nhập. Lần chạy thành công ghi `catalog-evidence/<harnessId>`, và các dòng model cùng effort quan sát được sẽ xuất hiện trong danh mục provider.

1. Mở model picker trong OpenCode TUI.
2. Chọn `devin` hoặc `antigravity`, rồi một model bên dưới. Id của dòng chính là id của nhà cung cấp, nên một lựa chọn có dạng `devin/swe-2-high` hoặc `antigravity/<model>`.
3. Khi dòng đó có biến thể effort, chọn biến thể bạn muốn: `devin/swe-2-high#max` chỉ effort `max` của model đó.
4. Nếu bạn không muốn chọn model cụ thể, chọn `nd-delegate` dưới một trong hai provider. Đó là **Foreign-default route**: phiên ngoại lai giữ mặc định của chính nó, và plugin không khẳng định gì về model cụ thể.

Khám phá lúc khởi động không gửi câu lệnh nào và không tốn lượt model. Nó bỏ qua Harness có trạng thái đã ghi là đăng xuất, và ghi receipt chẩn đoán thay vì công bố dòng khi phép dò thất bại hoặc quá hạn. Đặt `HMOC_STEWARD_STARTUP_DISCOVERY=off` để bỏ qua khám phá cho một tiến trình. Không có bằng chứng danh mục, mỗi provider chỉ công bố dòng foreign-default.

Phiên con bắt đầu với model mà lời gọi của nó nêu. Hãy tiếp tục cuộc hội thoại đó bằng `sessionID` của nó thay vì tạo phiên con mới với model khác.

---

## 5. Giao tác vụ đầu tiên

Yêu cầu agent OpenCode gọi công cụ `subagent` tích hợp, ghim vào một agent Harness:

```text
Gọi subagent với agent "devin-delegate", description "Kiểm tra logic thử lại",
và prompt "Kiểm tra xử lý lỗi trong src/acp.ts". Chạy ở foreground và tóm tắt
những gì tìm được.
```

- Phiên con chạy trong một phiên Devin native thật. Bản ghi hội thoại, các phần công cụ và thẻ quyền hiện trong OpenCode, còn phiên ngoại lai nằm ở phía Devin.
- Thêm `background: true` để khởi chạy phiên con và tiếp tục làm việc; host sẽ báo khi phiên con xong.
- Truyền `sessionID` trả về để tiếp tục đúng cuộc hội thoại con đó. Trình điều khiển nạp lại phiên ngoại lai đã gắn kết qua `session/load` khi Harness quảng bá năng lực đó.
- Dùng `agent: "antigravity-delegate"` cho Antigravity. Muốn ghim model, thêm `model: "devin/swe-2-high#max"` với id mà provider quảng bá.

Hủy lượt sẽ gửi `session/cancel` tới phiên ngoại lai đang gắn kết và chờ tất toán. Bản thân công cụ `subagent` tích hợp không đổi: các agent OpenCode thông thường vẫn dùng nó y như trước.

---

## 6. Đặt đường dẫn thực thi khi mặc định sai

Nếu tệp thực thi của Harness không nằm ở nơi plugin tìm, hãy đặt đường dẫn trong `opencode.json`. Devin ưu tiên tuỳ chọn này hơn `DEVIN_BIN`; Antigravity ưu tiên `AGY_ACP_BIN` hơn nó.

```jsonc
{
  "plugins": [
    {
      "package": "hmoc-steward-acp",
      "options": {
        "harnesses": {
          "antigravity": {
            "bin": "/opt/antigravity-acp/agy_acp_server.par"
          }
        }
      }
    }
  ]
}
```

Một dự án cũng có thể đặt `"bridge": true` cho một Harness để phiên đó gọi ngược vào OpenCode qua `execute` với đúng hai năng lực, `delegate` và `child_status`. Bridge mặc định tắt và được cấp theo từng binding mới.

Model và effort không phải tuỳ chọn của plugin. Mọi khoá bên trong `harnesses.<id>` ngoài `bin` hoặc `bridge` đều làm plugin từ chối nạp kèm tên khoá; hãy chọn model trong OpenCode.

---

## 7. Bước tiếp theo và tài liệu liên quan

- Khám phá lúc khởi động, chọn model, phiên con và quyền: [Hướng dẫn vận hành](./operations.vi.md) ([English](./operations.md))
- Lỗi, xác thực, khôi phục và giới hạn nền tảng: [Tham chiếu hỗ trợ và an toàn](./support.vi.md) ([English](./support.md))
- Tổng quan kho mã và tài liệu dự án: [README.md](../README.md), [PROJECT.md](../PROJECT.md), [ROADMAP.md](../ROADMAP.md), [GLOSSARY.md](../GLOSSARY.md), [SECURITY.md](../SECURITY.md)
