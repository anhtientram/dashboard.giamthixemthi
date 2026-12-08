# Hướng dẫn sử dụng & Chia sẻ Online — App Xếp Giám Thị Coi Thi

Ứng dụng chạy **100% trên trình duyệt** (không cần cài đặt Node/Python phức tạp, không cần máy chủ lưu dữ liệu — mọi danh sách giáo viên và lịch coi thi chỉ nằm trên máy của Thầy/Cô).

---

## 1. Cách chạy trực tiếp trên máy Mac (offline hoàn toàn)

1. Mở thư mục `app-xep-giam-thi`.
2. Nhấp đúp vào file **`chay_ung_dung.command`** (lần đầu trên macOS nếu bị hỏi quyền, chuột phải -> **Open**).
3. Trình duyệt tự mở tại địa chỉ `http://localhost:8765`.

*(Nếu dùng Windows, mở PowerShell/CMD trong thư mục `app-xep-giam-thi` và chạy `python -m http.server 8765` rồi mở `http://localhost:8765`).*

---

## 2. Cách đưa lên mạng để chia sẻ link cho Thầy/Cô khác dùng chung (Miễn phí trong 10 giây)

### Cách nhanh nhất: Netlify Drop
1. Truy cập https://app.netlify.com/drop trên trình duyệt.
2. Kéo nguyên thư mục **`app-xep-giam-thi`** thả vào trang web.
3. Sau vài giây sẽ có ngay đường link `https://...netlify.app` để gửi cho giáo vụ/đồng nghiệp dùng chung trên mọi máy tính, mọi hệ điều hành!

### Các lựa chọn khác (cũng miễn phí)
- **Cloudflare Pages**: Kéo thả hoặc tải thư mục `app-xep-giam-thi` lên Cloudflare Pages (thư mục gốc `.`, không cần build command).
- **GitHub Pages / Vercel**: Đẩy thư mục `app-xep-giam-thi` lên repository và bật Pages/Static Hosting.

---

## 3. Quy trình 5 bước sử dụng

1. **Bước 1 — Thông tin & Giáo viên**: Nhập tên Hội đồng, quyết định, năm học. Kéo thả file Excel danh sách giáo viên toàn trường (hỗ trợ cả file mẫu `DS GIÁM THỊ COI THI_HK1.xlsx` lẫn bảng Excel thông thường). Đánh dấu ❤️ **Sức khoẻ yếu** và chọn phòng ưu tiên (tầng trệt) cho các giáo viên cần hỗ trợ.
2. **Bước 2 — Phòng thi & Buổi thi**: Tạo nhanh dãy phòng (bỏ qua P13, thêm phòng CN1, CN2, HT...), nhập từ file PDF `Thống kê KTTT` theo từng Nhóm, hoặc dán từ Excel; kiểm tra danh sách các buổi thi.
3. **Bước 3 — Lịch trực (`x` / `VP` / `GS`)**: Bấm vào từng ô để đánh dấu giáo viên coi thi (`x`), trực văn phòng (`VP`), giám sát (`GS`), hoặc nghỉ (`—`).
4. **Bước 4 — Xếp Giám thị Tự động & Điều chỉnh**: Nhấn **⚡ Xếp Giám thị Tự động**. Có thể dùng **📌 Ghim**, **⇄ Đổi chỗ 2 cú nhấp chuột**, hoặc chọn trực tiếp ở ô thả xuống để điều chỉnh thủ công cho GV sức khoẻ yếu hay trường hợp đặc biệt.
5. **Bước 5 — Xem trước & Xuất File**: Xem trước chuẩn trang A4, bấm **📦 Tải trọn bộ 5 file (.zip)** (gồm `1A`, `1B`, `2`, `3`, `4`) hoặc tải riêng từng file `.xlsx`, hoặc bấm **🖨️ In / Lưu PDF**.
