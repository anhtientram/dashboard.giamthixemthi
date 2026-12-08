# Ứng dụng Xếp Giám Thị Coi Thi

Ứng dụng web tĩnh (100% client-side HTML/CSS/JavaScript, không cần backend, bảo mật dữ liệu giáo viên ngay trên trình duyệt của người dùng) dùng để xếp lịch Giám thị coi thi vào các kỳ kiểm tra và xuất trọn bộ 4 bộ biểu mẫu chuẩn in A4.

## Tính năng chính

1. **Nhập liệu linh hoạt**:
   - Đọc file Excel danh sách giáo viên toàn trường (tự nhận diện cả file mẫu `DS GIÁM THỊ COI THI` nhiều sheet lẫn bảng danh sách thông thường), kèm nút tải file Excel mẫu.
   - Nhập phòng thi & sĩ số bằng tạo nhanh (bỏ qua P13, thêm phòng đặc biệt CN/HT), dán từ Excel, nhập Excel/CSV hoặc PDF `Thống kê KTTT`.
   - Đánh dấu giáo viên **Sức khoẻ yếu** & chọn danh sách phòng ưu tiên (tầng trệt).
2. **Xếp Giám thị Tự động (6 quy tắc) & Điều chỉnh thủ công**:
   - Không lặp lại phòng thi cũ giữa các buổi.
   - Không lặp lại cặp Giám thị 1 – Giám thị 2 giữa các buổi.
   - Tránh xếp giám thị coi đúng môn mình dạy (ưu tiên đẩy sang GT2 nếu thiếu nhân sự).
   - Tránh xếp 2 giám thị cùng môn dạy chung 1 phòng.
   - Cân bằng luân phiên GT1 / GT2 / GT3 công bằng giữa các buổi.
   - Hỗ trợ **Ghim (📌)**, **Đổi chỗ 2 cú nhấp chuột (⇄)** và chọn trực tiếp từng ô.
3. **Xuất 5 file Excel (.xlsx) chuẩn A4 / ZIP / In trực tiếp (PDF)**:
   - **1A**: Danh sách phân công phòng thi (GT1 - GT2) từng buổi + Tổng hợp theo GV.
   - **1B**: Danh sách giám thị đính kèm Quyết định (`x` / `VP` / `GIÁM SÁT`).
   - **2**: Biên bản giao nhận đề thi (GT1 ký nhận đề — A4 Dọc).
   - **3**: Biên bản giao nhận bài thi (File thu bài — A4 Ngang).
   - **4**: Bảng điểm danh thí sinh các phòng thi (A4 Ngang).

## Cách chạy cục bộ trên máy tính

- **macOS**: Nhấp đúp file `chay_ung_dung.command` (mở trình duyệt tại `http://localhost:8765`).
- **Windows / Linux**: Chạy `python -m http.server 8765` trong thư mục dự án và mở `http://localhost:8765`.

## Đồng bộ Git với GitHub

```bash
git pull origin main
git add .
git commit -m "Cap nhat tinh nang"
git push origin main
```
