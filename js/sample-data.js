// js/sample-data.js
// 100% synthetic demo dataset modeling a realistic school exam council (no real teacher names).

import { nextId } from './importers.js';

export function createSyntheticDemoState() {
  const teachersSpec = [
    // VP (3)
    ['Nguyễn Minh', 'TUẤN', 'Học vụ', 'VP', false],
    ['Trần Thị Thu', 'HÀ', 'Học vụ', 'VP', false],
    ['Lê Hoàng', 'PHÚC', 'Sinh', 'VP', false],
    // Giám sát (1)
    ['Phạm Thị Ngọc', 'LAN', 'Toán', 'GS', false],
    // Ngữ văn (10)
    ['Võ Thị Thanh', 'HƯƠNG', 'Văn', 'x', false],
    ['Đặng Thị', 'MAI', 'Văn', 'x', false],
    ['Bùi Ngọc', 'ANH', 'Văn', 'x', false],
    ['Hoàng Thị Kim', 'OANH', 'Văn', 'x', true], // Sức khoẻ yếu #1
    ['Phan Thị', 'THẢO', 'Văn', 'x', false],
    ['Đỗ Minh', 'QUÂN', 'Văn', 'x', false],
    ['Ngô Thị Hồng', 'NHUNG', 'Văn', 'x', false],
    ['Dương Thị', 'TRANG', 'Văn', 'x', false],
    ['Trịnh Thị', 'HIỀN', 'Văn', 'x', false],
    ['Lý Thị Ngọc', 'DUNG', 'Văn', 'x', false],
    // Toán (10)
    ['Nguyễn Thành', 'LONG', 'Toán', 'x', false],
    ['Trần Quốc', 'BẢO', 'Toán', 'x', false],
    ['Lê Thị Bích', 'NGỌC', 'Toán', 'x', false],
    ['Phạm Văn', 'HÙNG', 'Toán', 'x', false],
    ['Huỳnh Tấn', 'PHÁT', 'Toán', 'x', false],
    ['Vũ Thị Thanh', 'TÂM', 'Toán', 'x', false],
    ['Đoàn Văn', 'NAM', 'Toán', 'x', false],
    ['Trương Minh', 'KHÔI', 'Toán', 'x', false],
    ['Nguyễn Thị Thuỷ', 'TIÊN', 'Toán', 'x', false],
    ['Cao Văn', 'ĐẠT', 'Toán', 'x', false],
    // Lý (6)
    ['Nguyễn Trung', 'HIẾU', 'Lý', 'x', false],
    ['Trần Văn', 'SANG', 'Lý', 'x', false],
    ['Phạm Thị Mỹ', 'LINH', 'Lý', 'x', false],
    ['Lê Anh', 'TUẤN', 'Lý', 'x', false],
    ['Võ Minh', 'NHẬT', 'Lý', 'x', false],
    ['Hà Thị', 'BÍCH', 'Lý', 'x', false],
    // Hoá (6)
    ['Nguyễn Thị Thu', 'TRANG', 'Hoá', 'x', false],
    ['Đặng Hoàng', 'NAM', 'Hoá', 'x', false],
    ['Bùi Thị Kim', 'YẾN', 'Hoá', 'x', false],
    ['Trần Tấn', 'PHƯỚC', 'Hoá', 'x', false],
    ['Lê Thị Hồng', 'THẮM', 'Hoá', 'x', false],
    ['Phạm Ngọc', 'SƠN', 'Hoá', 'x', false],
    // Sinh (5)
    ['Nguyễn Khánh', 'QUỲNH', 'Sinh', 'x', false],
    ['Trần Văn', 'TÀI', 'Sinh', 'x', false],
    ['Lê Thị', 'DỊU', 'Sinh', 'x', true], // Sức khoẻ yếu #2
    ['Võ Hoàng', 'BÌNH', 'Sinh', 'x', false],
    ['Phạm Thị Thanh', 'THUỲ', 'Sinh', 'x', false],
    // Sử (5)
    ['Nguyễn Thị', 'HẢO', 'Sử', 'x', false],
    ['Hoàng Thị', 'UYÊN', 'Sử', 'x', false],
    ['Đỗ Thị', 'NƯƠNG', 'Sử', 'x', false],
    ['Lê Văn', 'KHÁNH', 'Sử', 'x', false],
    ['Trần Thị', 'TÚ', 'Sử', 'x', false],
    // Địa (4)
    ['Nguyễn Quốc', 'DŨNG', 'Địa', 'x', false],
    ['Trần Văn', 'LỘC', 'Địa', 'x', false],
    ['Phạm Thị Ngọc', 'TRÂM', 'Địa', 'x', false],
    ['Dương Thị', 'YẾN', 'Địa', 'x', false],
    // Anh (5)
    ['Huỳnh Thiên', 'BÌNH', 'Anh', 'x', false],
    ['Nguyễn Phương', 'VY', 'Anh', 'x', false],
    ['Bùi Anh', 'KHOA', 'Anh', 'x', false],
    ['Trần Ngọc', 'CẨM', 'Anh', 'x', false],
    ['Phạm Đỗ', 'PHƯƠNG', 'Anh', 'x', false],
    // KTPL + Tin + CN + GT + NV (5)
    ['Võ Thanh', 'HẬU', 'KTPL', 'x', false],
    ['Đinh Thị Mỹ', 'CHUNG', 'KTPL', 'x', false],
    ['Nguyễn Văn', 'LUẬT', 'GT', 'x', false],
    ['Bùi Thanh', 'VÂN', 'GT', 'x', false],
    ['Vũ Duy', 'PHONG', 'CN', 'x', false],
  ];

  // Build 45 rooms: P1..P12, P14..P42, CN1, CN2, HT1, HT2 (skipping P13)
  const rooms = [];
  for (let i = 1; i <= 42; i++) {
    if (i === 13) continue;
    rooms.push({
      id: nextId('rm'),
      name: `P${i}`,
      studentCount: i <= 2 ? 30 : i === 6 ? 18 : i === 41 ? 22 : 28,
      zone: i <= 6 ? 'Tầng trệt' : '',
    });
  }
  for (const sp of ['CN1', 'CN2', 'HT1', 'HT2']) {
    rooms.push({
      id: nextId('rm'),
      name: sp,
      studentCount: 28,
      zone: '',
    });
  }

  const groundRoomIds = rooms.filter((r) => r.zone === 'Tầng trệt').map((r) => r.id);

  const teachers = teachersSpec.map(([ho, ten, subject, role, weak]) => ({
    id: nextId('gv'),
    ho,
    ten,
    subject,
    defaultDuty: role,
    healthLimited: weak,
    allowedRooms: weak ? [...groundRoomIds] : [],
    note: weak ? 'Sức khoẻ yếu - ưu tiên tầng trệt' : '',
  }));

  const allRoomIds = rooms.map((r) => r.id);
  const sessions = [
    {
      id: nextId('buoi'),
      code: 'T1',
      weekday: 'THỨ NĂM',
      date: '17/12/2026',
      subject: 'NGỮ VĂN',
      duration: "90'",
      roomIds: [...allRoomIds],
    },
    {
      id: nextId('buoi'),
      code: 'T2',
      weekday: 'THỨ NĂM',
      date: '17/12/2026',
      subject: 'LÍ/KTPL',
      duration: "45'",
      roomIds: [...allRoomIds],
    },
    {
      id: nextId('buoi'),
      code: 'T3',
      weekday: 'THỨ BẢY',
      date: '19/12/2026',
      subject: 'TOÁN',
      duration: "90'",
      roomIds: [...allRoomIds],
    },
    {
      id: nextId('buoi'),
      code: 'T4',
      weekday: 'THỨ BẢY',
      date: '19/12/2026',
      subject: 'HOÁ/SỬ-SINH/ĐỊA',
      duration: "45'",
      roomIds: [...allRoomIds],
    },
  ];

  const dutyMatrix = {};
  teachers.forEach((t, idx) => {
    dutyMatrix[t.id] = {};
    const baseRole = teachersSpec[idx][3];
    sessions.forEach((s) => {
      dutyMatrix[t.id][s.id] = baseRole;
    });
  });

  const council = {
    id: nextId('hd'),
    name: 'KHỐI 12A (CS1 - Mẫu)',
    cohortTitle: 'KHỐI 12 NGÀY - NĂM HỌC 2026 - 2027',
    examTitle: 'DANH SÁCH GIÁM THỊ COI THI CUỐI HỌC KỲ 1',
    schoolYear: '2026 - 2027',
    decisionText: '(đính kèm quyết định số 128/QĐ-GDNN-GDTX ngày 10/12/2026 của Giám đốc TT.GDNN-GDTX Quận 12)',
    sessionTimeInfo: '* BUỔI SÁNG: (Bắt đầu từ: 7g00)',
    arrivalNote: '- Giám thị có mặt tại hội đồng thi lúc 6g45',
    teachers,
    rooms,
    sessions,
    dutyMatrix,
    pins: {},
    schedule: null,
  };

  return {
    appMeta: {
      orgLine1: 'SỞ GIÁO DỤC & ĐÀO TẠO TP. HỒ CHÍ MINH',
      orgLine2: 'TRUNG TÂM GIÁO DỤC NGHỀ NGHIỆP',
      orgLine3: 'GIÁO DỤC THƯỜNG XUYÊN QUẬN 12',
      shortOrgName: 'TRUNG TÂM GDNN-GDTX QUẬN 12',
      extraPapersPerRoom: 0,
      excludedRoomNumbers: '13',
    },
    masterTeachers: teachers.map((t) => ({ ...t })),
    councils: [council],
    activeCouncilId: council.id,
  };
}
