# Hướng dẫn cài đặt nhờ trợ lý AI

> [!NOTE]
> English is canonical ([agent-install.md](./agent-install.md)). Bản tiếng Anh là bản chuẩn; hướng dẫn tiếng Việt này được đồng bộ cho phiên bản `0.9.0`.

Dùng hướng dẫn này khi bạn muốn trợ lý lập trình AI—hoặc một câu lệnh dán nhanh trong OpenCode—kiểm tra điều kiện tiên quyết, cài `hmoc-steward-acp`, cấu hình `opencode.json` và xác minh các Harness một cách an toàn. Tài liệu cho `0.9.0`.

## 1. Cách A: Nạp skill cài đặt tự động

Nếu trợ lý của bạn hỗ trợ `SKILL.md`, hãy chép [skills/hmoc-steward-acp-onboarding/SKILL.md](../skills/hmoc-steward-acp-onboarding/SKILL.md) vào thư mục skill cá nhân hoặc của dự án (ví dụ `.opencode/skills/hmoc-steward-acp-onboarding/SKILL.md`). Sau đó hãy yêu cầu trợ lý cài đặt `hmoc-steward-acp`.

## 2. Cách B: Câu lệnh copy-paste cho trợ lý AI

Nếu bạn mở phiên trợ lý mới mà chưa nạp tệp skill, hãy dán nguyên văn prompt sau:

```text
Giúp tôi cài đặt và kiểm tra hmoc-steward-acp@0.9.0 cho OpenCode V2 bằng đúng các lệnh và cờ đã xác minh:
1. Chạy `npx hmoc-steward-acp --check` trước (chỉ đọc) và tóm tắt phiên bản OpenCode V2 cùng trạng thái năm Harness (`devin`, `antigravity`, `claude-acp`, `cursor` / Grok Build, `github-copilot`). Nếu có xung đột tương thích, chạy thêm `npx hmoc-steward-acp --diagnostics` để xuất báo cáo đã ẩn bí mật (hoặc dùng `hmoc_steward_doctor` / `/acp-doctor` khi plugin đã nạp trong OpenCode).
2. Hỏi tôi muốn cài toàn cục (`opencode plugin add hmoc-steward-acp@0.9.0` hoặc `npx hmoc-steward-acp`) hay theo dự án (`npx hmoc-steward-acp --project .`), và chỉ truyền `--force` nếu tôi xác nhận ghi cấu hình trước khi cài CLI Harness.
3. Tuyệt đối không ghi API key, token hay các khóa đã ngừng hỗ trợ (như khóa bỏ qua quyền hoặc khóa chọn model/thinking) vào `opencode.json`. Bên trong `plugins[].options.harnesses.<id>`, các khóa hoạt động là `bin`, `bridge` (`boolean | "same-provider" | "same-provider-auto"`), và `runtimeVariant` (`"cli" | "language-server"`); khóa cấp cao nhất `granularDenyPolicy` nhận `"explicit-only"` (mặc định) hoặc `"persist-plain-reject"`.
4. Sau khi cấu hình xong, nhắc tôi nạp lại cấu hình OpenCode và mở `/acp-harnesses` (TUI) hoặc Settings > ACP Harnesses (Desktop GUI, yêu cầu OpenCode >= 2.6.0) để kiểm tra đăng nhập và danh sách model (kể cả Auto / Account default trên GitHub Copilot miễn phí).
```

## 3. Tham chiếu lệnh cài đặt và tùy chọn hợp lệ

Trợ lý chỉ nên sử dụng đúng các lệnh và cờ đã xác minh dưới đây:

```bash
npx hmoc-steward-acp --check         # kiểm tra chỉ đọc cho OpenCode V2 và các tệp thực thi Harness
npx hmoc-steward-acp --diagnostics   # báo cáo môi trường & xung đột đã ẩn bí mật (tùy chọn --json)
opencode plugin add hmoc-steward-acp@0.9.0
npx hmoc-steward-acp                 # kiểm tra điều kiện và ghi opencode.json toàn cục
npx hmoc-steward-acp --project .     # ghi <dir>/opencode.json cho dự án hiện tại
npx hmoc-steward-acp --force         # ghi opencode.json ngay cả khi chưa phát hiện CLI Harness nào
```

Các cờ hỗ trợ: `--scope global|project`, `--project [dir]`, `--spec <spec>`, `--check`, `--diagnostics [--json]`, `--force`, và `--version`.

Khi cần ghi đè đường dẫn tệp thực thi hoặc chỉnh chế độ cầu nối, chỉ cấu hình các khóa hoạt động trong `opencode.json`:

```jsonc
{
  "plugins": [
    {
      "package": "hmoc-steward-acp",
      "options": {
        "harnesses": {
          "devin": {
            "bin": "devin",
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

## 4. Quy tắc an toàn và lưu ý quyền riêng tư `opencode/big-pickle`

> [!IMPORTANT]
> **Lưu ý quyền riêng tư cho điểm cuối miễn phí `opencode/big-pickle`:** Nếu bạn chạy bước cài đặt hoặc phiên làm việc bằng model miễn phí không cần đăng nhập `opencode/big-pickle`, nội dung prompt, ngữ cảnh tệp và phản hồi có thể được nhà cung cấp ghi nhật ký và lưu giữ để đánh giá hoặc huấn luyện model. Tuyệt đối **không** gửi mã nguồn bí mật, tài sản độc quyền, dữ liệu nhạy cảm của khách hàng hoặc thông tin xác thực khi đang dùng `opencode/big-pickle`.

- Không bao giờ dán API key, OAuth token hay mật khẩu vào tùy chọn plugin trong `opencode.json`.
- Đăng nhập qua quy trình chính thức của từng Harness (`devin auth login`, `agy`, `claude auth login`, `grok login` / `cursor-agent login`, hoặc GitHub Copilot OAuth) hay qua `/acp-harnesses` và `/connect` của OpenCode.

## 5. Tài liệu liên quan

- Cài đặt từng bước và lượt ủy quyền đầu tiên: [Hướng dẫn bắt đầu nhanh](./quickstart.vi.md) ([English](./quickstart.md))
- Hành vi hằng ngày, phiên con và tùy chọn: [Hướng dẫn vận hành](./operations.vi.md) ([English](./operations.md))
- Chẩn đoán lỗi và ranh giới an toàn: [Tham chiếu hỗ trợ và an toàn](./support.vi.md) ([English](./support.md))
- Tổng quan và mô hình an toàn: [README](./README.vi.md) · [Security](../SECURITY.md)
