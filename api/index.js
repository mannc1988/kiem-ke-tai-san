const mysql = require('mysql2/promise');
const CryptoJS = require('crypto-js');
const fetch = require('node-fetch');

// Cấu hình khóa bí mật AES
const SECRET_KEY = 'ManNC@2026_SecureKeyAivenMySQL!';

// Cấu hình kết nối Aiven MySQL
const dbConfig = {
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    port: process.env.DB_PORT,
    ssl: { 
        rejectUnauthorized: true, 
        ca: process.env.DB_CA_CERT 
    }
};

function encryptData(plainText) {
    if (plainText === undefined || plainText === null || plainText === '') return '';
    return CryptoJS.AES.encrypt(plainText.toString(), SECRET_KEY).toString();
}

function decryptData(cipherText) {
    if (!cipherText) return '';
    try {
        const bytes = CryptoJS.AES.decrypt(cipherText.toString(), SECRET_KEY);
        const originalText = bytes.toString(CryptoJS.enc.Utf8);
        return originalText || cipherText; 
    } catch (e) {
        return cipherText; 
    }
}

// Helper: Giải mã toàn bộ đối tượng (Object) đệ quy về dạng Plain-Text
function decryptObjectFields(obj) {
    if (!obj || typeof obj !== 'object') return null;
    const decryptedObj = {};
    for (const key in obj) {
        if (Object.prototype.hasOwnProperty.call(obj, key)) {
            const val = obj[key];
            if (val !== null && val !== undefined) {
                if (typeof val === 'object') {
                    decryptedObj[key] = decryptObjectFields(val);
                } else {
                    decryptedObj[key] = decryptData(val);
                }
            } else {
                decryptedObj[key] = val;
            }
        }
    }
    return decryptedObj;
}

// Hàm chuẩn hóa giá trị active về dạng số thuần (1 hoặc 0) trước khi mã hóa lại
function getRawActiveNumber(activeInput) {
    if (activeInput === undefined || activeInput === null || activeInput === '') return 1;
    const decrypted = decryptData(activeInput).toString().trim();
    const val = Number(decrypted);
    return isNaN(val) ? 1 : (val !== 0 ? 1 : 0);
}

// Helper: Ghi nhật ký tác động (Audit Log - Mã hóa 100% các cột TEXT ngoại trừ id)
async function logAssetAction(connection, { ts_id, action_type, performed_by, old_data, new_data, note }) {
    try {
        const sql = 'INSERT INTO asset_audit_logs (ts_id, action_type, performed_by, old_data, new_data, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)';
        
        // 1. Chuẩn hóa dữ liệu về dạng chuỗi/object Plain-Text trước khi mã hóa
        const rawTsId = (decryptData(ts_id) || ts_id || 'SYSTEM').toString().trim();
        const rawActionType = (action_type || '').toString().trim();
        const rawUser = (decryptData(performed_by) || performed_by || 'Hệ thống').toString().trim();
        const rawNote = (note || '').toString().trim();

        // 2. Giải mã đệ quy old_data & new_data nếu chúng chứa các trường bị mã hóa sẵn
        const plainOldData = old_data ? decryptObjectFields(old_data) : null;
        const plainNewData = new_data ? decryptObjectFields(new_data) : null;

        // 3. Mã hóa toàn bộ các cột kiểu TEXT trước khi lưu CSDL
        const encTsId = encryptData(rawTsId);
        const encActionType = encryptData(rawActionType);
        const encUser = encryptData(rawUser);
        const encOldData = encryptData(plainOldData ? JSON.stringify(plainOldData) : '');
        const encNewData = encryptData(plainNewData ? JSON.stringify(plainNewData) : '');
        const encNote = encryptData(rawNote);
        const encCreatedAt = encryptData(new Date().toISOString());

        await connection.execute(sql, [
            encTsId,
            encActionType,
            encUser,
            encOldData,
            encNewData,
            encNote,
            encCreatedAt
        ]);
    } catch (err) {
        console.error('Lỗi khi ghi Audit Log:', err);
    }
}

module.exports = async (req, res) => {
    res.setHeader('Access-Control-Allow-Credentials', true);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,PATCH,DELETE,POST,PUT');
    res.setHeader('Access-Control-Allow-Headers', 'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version');

    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }
    const action = req.query.action || (req.body && req.body.action);
    let connection;

    try {
        if (!action) {
            return res.status(400).json({ success: false, error: 'Thiếu tham số action yêu cầu' });
        }

        connection = await mysql.createConnection(dbConfig);
        // ACTION: GET_ASSET_LOGS (LẤY VÀ GIẢI MÃ CÁC BẢN GHI LOG TÁC ĐỘNG)
        if (action === 'get_asset_logs') {
    try {
        const rawTsId = (req.body && req.body.ts_id) || req.query.ts_id || '';

        // 1. Tháo mã hóa / Chuẩn hóa mã tài sản nếu người dùng truyền lên
        let targetTsId = '';
        if (rawTsId && rawTsId.toString().trim() !== '') {
            const decSearch = typeof decryptData === 'function' ? decryptData(rawTsId) : rawTsId;
            targetTsId = (decSearch || rawTsId).toString().trim().toLowerCase();
        }

        // Helper chuyển đổi nhiều định dạng thời gian về timestamp (ms) để sắp xếp chính xác
        const parseLogTimestamp = (dateVal) => {
            if (!dateVal) return 0;
            const str = String(dateVal).trim();
            if (!str) return 0;

            // Thử parse trực tiếp (ISO string, Date string, SQL datetime)
            const directTime = Date.parse(str);
            if (!Number.isNaN(directTime)) return directTime;

            // Hỗ trợ định dạng "HH:mm:ss dd/MM/yyyy" hoặc "HH:mm:ss, dd/MM/yyyy" hoặc "dd/MM/yyyy, HH:mm:ss"
            const matchTimeDate = str.match(/^(\d{1,2}:\d{2}(?::\d{2})?),?\s+(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
            if (matchTimeDate) {
                const [, timePart, day, month, year] = matchTimeDate;
                const [hh = '00', mm = '00', ss = '00'] = timePart.split(':');
                const d = new Date(
                    Number(year),
                    Number(month) - 1,
                    Number(day),
                    Number(hh),
                    Number(mm),
                    Number(ss)
                );
                if (!Number.isNaN(d.getTime())) return d.getTime();
            }

            const matchDateTime = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4}),?\s+(\d{1,2}:\d{2}(?::\d{2})?)$/);
            if (matchDateTime) {
                const [, day, month, year, timePart] = matchDateTime;
                const [hh = '00', mm = '00', ss = '00'] = timePart.split(':');
                const d = new Date(
                    Number(year),
                    Number(month) - 1,
                    Number(day),
                    Number(hh),
                    Number(mm),
                    Number(ss)
                );
                if (!Number.isNaN(d.getTime())) return d.getTime();
            }

            return 0;
        };

        // 2. Lấy dữ liệu từ bảng asset_audit_logs
        const sql = 'SELECT * FROM asset_audit_logs ORDER BY id DESC';
        const [rows] = await connection.execute(sql);

        const logs = [];
        for (const item of rows) {
            try {
                const decTsId = (typeof decryptData === 'function' ? decryptData(item.ts_id) : item.ts_id) || item.ts_id || '';
                const cleanTsId = decTsId.toString().trim();

                if (targetTsId && cleanTsId.toLowerCase() !== targetTsId) {
                    continue;
                }

                const decActionType = (typeof decryptData === 'function' ? decryptData(item.action_type) : item.action_type) || item.action_type || '';
                const decPerformedBy = (typeof decryptData === 'function' ? decryptData(item.performed_by) : item.performed_by) || item.performed_by || 'Hệ thống';
                const decNote = (typeof decryptData === 'function' ? decryptData(item.note) : item.note) || item.note || '';
                const decCreatedAt = (typeof decryptData === 'function' ? decryptData(item.created_at) : item.created_at) || item.created_at || '';

                const decOldDataStr = typeof decryptData === 'function' ? decryptData(item.old_data) : item.old_data;
                const decNewDataStr = typeof decryptData === 'function' ? decryptData(item.new_data) : item.new_data;

                let parsedOldData = null;
                let parsedNewData = null;

                if (decOldDataStr) {
                    try {
                        parsedOldData = typeof decOldDataStr === 'object' ? decOldDataStr : JSON.parse(decOldDataStr);
                    } catch (e) {
                        parsedOldData = decOldDataStr;
                    }
                }

                if (decNewDataStr) {
                    try {
                        parsedNewData = typeof decNewDataStr === 'object' ? decNewDataStr : JSON.parse(decNewDataStr);
                    } catch (e) {
                        parsedNewData = decNewDataStr;
                    }
                }

                logs.push({
                    id: item.id,
                    ts_id: cleanTsId,
                    action_type: decActionType,
                    performed_by: decPerformedBy,
                    old_data: parsedOldData,
                    new_data: parsedNewData,
                    note: decNote,
                    created_at: decCreatedAt,
                    _sortTime: parseLogTimestamp(decCreatedAt)
                });
            } catch (lineErr) {
                console.error(`Lỗi giải mã dòng log ID ${item.id}:`, lineErr);
            }
        }

        // 3. Sắp xếp theo thời gian mới nhất lên đầu (nếu cùng mốc thời gian thì ưu tiên id lớn hơn)
        logs.sort((a, b) => {
            if (b._sortTime !== a._sortTime) {
                return b._sortTime - a._sortTime;
            }
            return Number(b.id || 0) - Number(a.id || 0);
        });

        const cleanLogs = logs.map(({ _sortTime, ...rest }) => rest);

        return res.status(200).json({
            success: true,
            total: cleanLogs.length,
            data: cleanLogs
        });
    } catch (err) {
        console.error('Lỗi API get_asset_logs:', err);
        return res.status(500).json({
            success: false,
            error: err.message || 'Lỗi máy chủ khi lấy nhật ký tác động!'
        });
    }
}
        // ACTION: GET_ASSET_LOGS (LẤY VÀ GIẢI MÃ TOÀN BỘ CỘT LOG TÁC ĐỘNG)
        if (action === 'get_asset_logs1') {
            try {
                const searchTsId = (req.body && req.body.ts_id) || req.query.ts_id || '';

                if (!searchTsId.toString().trim()) {
                    return res.status(200).json({ success: false, message: 'Thiếu mã tài sản!' });
                }

                // Chuẩn hóa và giải mã mã tài sản cần tìm từ client
                const targetTsId = decryptData(searchTsId).toString().trim().toLowerCase();
                
                const sql = 'SELECT * FROM asset_audit_logs ORDER BY id DESC';
                const [rows] = await connection.execute(sql);

                const logs = [];
                for (const item of rows) {
                    try {
                        // 1. Giải mã cột ts_id
                        const decTsId = decryptData(item.ts_id).toString().trim();

                        // 2. So sánh mã tài sản sau khi giải mã
                        if (decTsId.toLowerCase() === targetTsId) {
                            // 3. Giải mã các cột kiểu TEXT
                            const decActionType = decryptData(item.action_type) || item.action_type;
                            const decPerformedBy = decryptData(item.performed_by) || item.performed_by || 'Hệ thống';
                            const decNote = decryptData(item.note) || item.note;
                            const decCreatedAt = decryptData(item.created_at) || item.created_at;

                            // 4. Giải mã chuỗi JSON old_data và new_data
                            const decOldDataStr = decryptData(item.old_data);
                            const decNewDataStr = decryptData(item.new_data);

                            let parsedOldData = null;
                            let parsedNewData = null;

                            try { 
                                parsedOldData = decOldDataStr ? JSON.parse(decOldDataStr) : null; 
                            } catch (e) { 
                                parsedOldData = decOldDataStr; 
                            }

                            try { 
                                parsedNewData = decNewDataStr ? JSON.parse(decNewDataStr) : null; 
                            } catch (e) { 
                                parsedNewData = decNewDataStr; 
                            }

                            logs.push({
                                id: item.id, // Cột id duy nhất giữ nguyên kiểu số INT
                                ts_id: decTsId,
                                action_type: decActionType,
                                performed_by: decPerformedBy,
                                old_data: parsedOldData,
                                new_data: parsedNewData,
                                note: decNote,
                                created_at: decCreatedAt
                            });
                        }
                    } catch (lineErr) {
                        console.error(`Lỗi giải mã dòng log ID ${item.id}:`, lineErr);
                    }
                }

                return res.status(200).json({ success: true, data: logs });
            } catch (err) {
                console.error('Lỗi get_asset_logs:', err);
                return res.status(500).json({ success: false, error: err.message });
            }
        }

        // 1. LẤY DỮ LIỆU BAN ĐẦU
        if (action === 'data') {
            const dot_id = req.query.dot_id;

            const [danh_sach] = await connection.execute('SELECT * FROM danh_sach_tai_san ORDER BY ma_tai_san DESC');
            const [dotRows] = await connection.execute('SELECT * FROM dot_kiem_ke ORDER BY id DESC');

            let sqlLichSu = 'SELECT * FROM lich_su_kk';
            let paramsLichSu = [];

            if (dot_id && dot_id.trim() !== '') {
                sqlLichSu += ' WHERE dot_id = ? ORDER BY id DESC';
                paramsLichSu.push(dot_id.trim());
            } else {
                sqlLichSu += ' ORDER BY id DESC';
            }

            const [lich_su] = await connection.execute(sqlLichSu, paramsLichSu);

            const dot_kiem_ke = dotRows.map(d => {
                const decActive = decryptData(d.active);
                const rawActiveNum = !isNaN(decActive) && decActive !== '' ? Number(decActive) : Number(d.active);
                return {
                    ...d,
                    name: decryptData(d.name),
                    active: isNaN(rawActiveNum) ? 1 : rawActiveNum
                };
            });

            return res.json({ success: true, danh_sach, dot_kiem_ke, lich_su });
        }

        // 1.1 TẠO MỚI ĐỢT KIỂM KÊ (LOG: CREATE)
        if (action === 'add_dot' && req.method === 'POST') {
            const { name, active, currentUser } = req.body;
            if (!name || !name.trim()) {
                return res.status(400).json({ success: false, error: 'Tên đợt kiểm kê không được để trống!' });
            }

            const rawName = decryptData(name).trim();
            const encName = encryptData(rawName);
            const rawActiveNum = getRawActiveNumber(active);
            const encActive = encryptData(rawActiveNum.toString());

            const [result] = await connection.execute(
                'INSERT INTO dot_kiem_ke (name, active) VALUES (?, ?)',
                [encName, encActive]
            );

            await logAssetAction(connection, {
                ts_id: 'DOT_' + result.insertId,
                action_type: 'CREATE',
                performed_by: currentUser || 'Hệ thống',
                old_data: null,
                new_data: { 
                    id: result.insertId, 
                    name: rawName, 
                    active: rawActiveNum 
                },
                note: 'Tạo mới đợt kiểm kê'
            });

            return res.json({ 
                success: true, 
                id: result.insertId, 
                name: rawName,
                active: rawActiveNum,
                message: 'Đã tạo đợt kiểm kê mới thành công!' 
            });
        }

        // 1.2 CẬP NHẬT ĐỢT KIỂM KÊ (LOG: UPDATE)
        if (action === 'update_dot' && req.method === 'POST') {
            const { id, name, active, currentUser } = req.body;
            if (!id || !name || !name.trim()) {
                return res.status(400).json({ success: false, error: 'Thiếu ID hoặc tên đợt kiểm kê cần cập nhật!' });
            }

            const cleanId = parseInt(id, 10);
            const rawName = decryptData(name).trim();
            const encName = encryptData(rawName);
            const rawActiveNum = getRawActiveNumber(active);
            const encActive = encryptData(rawActiveNum.toString());

            const [oldRows] = await connection.execute('SELECT * FROM dot_kiem_ke WHERE id = ?', [cleanId]);

            const [result] = await connection.execute(
                'UPDATE dot_kiem_ke SET name = ?, active = ? WHERE id = ?',
                [encName, encActive, cleanId]
            );

            if (result.affectedRows > 0) {
                await logAssetAction(connection, {
                    ts_id: 'DOT_' + cleanId,
                    action_type: 'UPDATE',
                    performed_by: currentUser || 'Hệ thống',
                    old_data: oldRows[0] ? decryptObjectFields(oldRows[0]) : null,
                    new_data: { 
                        id: cleanId, 
                        name: rawName, 
                        active: rawActiveNum 
                    },
                    note: 'Cập nhật thông tin đợt kiểm kê'
                });

                return res.json({ success: true, message: 'Đã cập nhật đợt kiểm kê thành công!' });
            } else {
                return res.status(404).json({ success: false, error: 'Không tìm thấy đợt kiểm kê cần cập nhật!' });
            }
        }

        // 1.3 BẬT/TẮT ACTIVE NHANH ĐỢT KIỂM KÊ (LOG: UPDATE)
        if (action === 'toggle_dot_active' && req.method === 'POST') {
            const { id, active, currentUser } = req.body;
            if (!id || active === undefined) {
                return res.status(400).json({ success: false, error: 'Thiếu ID hoặc trạng thái active!' });
            }

            const cleanId = parseInt(id, 10);
            const rawActiveNum = getRawActiveNumber(active);
            const encActive = encryptData(rawActiveNum.toString());

            const [oldRows] = await connection.execute('SELECT * FROM dot_kiem_ke WHERE id = ?', [cleanId]);

            const [result] = await connection.execute(
                'UPDATE dot_kiem_ke SET active = ? WHERE id = ?',
                [encActive, cleanId]
            );

            if (result.affectedRows > 0) {
                await logAssetAction(connection, {
                    ts_id: 'DOT_' + cleanId,
                    action_type: 'UPDATE',
                    performed_by: currentUser || 'Hệ thống',
                    old_data: oldRows[0] ? decryptObjectFields(oldRows[0]) : null,
                    new_data: { 
                        id: cleanId, 
                        name: oldRows[0] ? decryptData(oldRows[0].name) : '', 
                        active: rawActiveNum 
                    },
                    note: 'Bật/tắt trạng thái đợt kiểm kê'
                });

                return res.json({ success: true, message: 'Đã thay đổi trạng thái kích hoạt!' });
            } else {
                return res.status(404).json({ success: false, error: 'Không tìm thấy đợt kiểm kê!' });
            }
        }

        // 1.4 XÓA ĐỢT KIỂM KÊ (LOG: DELETE)
        if (action === 'delete_dot' && req.method === 'POST') {
            const { id, currentUser } = req.body;
            if (!id) {
                return res.status(400).json({ success: false, error: 'Thiếu ID đợt kiểm kê cần xóa!' });
            }

            const cleanId = parseInt(id, 10);
            const [oldRows] = await connection.execute('SELECT * FROM dot_kiem_ke WHERE id = ?', [cleanId]);

            const [result] = await connection.execute(
                'DELETE FROM dot_kiem_ke WHERE id = ?',
                [cleanId]
            );

            if (result.affectedRows > 0) {
                await logAssetAction(connection, {
                    ts_id: 'DOT_' + cleanId,
                    action_type: 'DELETE',
                    performed_by: currentUser || 'Hệ thống',
                    old_data: oldRows[0] ? decryptObjectFields(oldRows[0]) : null,
                    new_data: null,
                    note: 'Xóa đợt kiểm kê'
                });

                return res.json({ success: true, message: 'Đã xóa đợt kiểm kê thành công!' });
            } else {
                return res.status(404).json({ success: false, error: 'Không tìm thấy đợt kiểm kê cần xóa!' });
            }
        }
// 2. PHÂN TRANG DATATABLE DANH MỤC TÀI SẢN (XỬ LÝ ĐẦY ĐỦ SEARCH & SORT)
// 2. PHÂN TRANG DATATABLE DANH MỤC TÀI SẢN (SỬA LỖI SẮP XẾP / SORTING)
        if (action === 'server_assets') {
    try {
        const draw = parseInt(req.query.draw) || 1;
        const start = parseInt(req.query.start) || 0;
        
        // Bổ sung: Ép kiểu nguyên length, xử lý linh hoạt chuỗi '-1' hoặc số -1
        const rawLength = req.query.length !== undefined ? parseInt(req.query.length) : 10;
        const length = isNaN(rawLength) ? 10 : rawLength;

        // A. Lấy từ khóa tìm kiếm (Search)
        let rawSearch = '';
        if (req.query.search) {
            if (typeof req.query.search === 'object') {
                rawSearch = req.query.search.value || '';
            } else if (typeof req.query.search === 'string') {
                rawSearch = req.query.search;
            }
        }
        if (!rawSearch && req.query['search[value]']) {
            rawSearch = req.query['search[value]'];
        }
        const searchValue = String(rawSearch).trim().toLowerCase();

        // B. Lấy vị trí cột và hướng sắp xếp (Order / Sort)
        let orderColIdx = 2; // Mặc định cột ma_tai_san
        let orderDir = 'desc';

        // Bóc tách linh hoạt các dạng query parameter mà Express parse
        if (req.query.order && req.query.order[0]) {
            orderColIdx = parseInt(req.query.order[0].column) || 0;
            orderDir = (req.query.order[0].dir || 'asc').toLowerCase();
        } else if (req.query['order[0][column]'] !== undefined) {
            orderColIdx = parseInt(req.query['order[0][column]']) || 0;
            orderDir = (req.query['order[0][dir]'] || 'asc').toLowerCase();
        }

        // Bản đồ ánh xạ Index cột sang tên trường Dữ liệu
        const fieldMap = [
            'stt',               // 0
            'hinh_anh',          // 1
            'ma_tai_san',        // 2
            'don_vi',            // 3
            'ten_tai_san',       // 4
            'nhom_tai_san',      // 5
            'nguyen_gia',        // 6
            'hao_mon_luy_ke',    // 7
            'gia_tri_con_lai',   // 8
            'ngay_dua_vao_sd',   // 9
            'trang_thai_sd',     // 10
            'trang_thai_qt',     // 11
            'bo_so',             // 12
            'can_bo_su_dung',    // 13
            'phong_ban_quan_ly', // 14
            'so_serial',         // 15
            'import_at'          // 16
        ];

        const sortField = fieldMap[orderColIdx] || 'ma_tai_san';

        // Helper giải mã an toàn ở Server-side
        const safeServerDecrypt = (val) => {
            if (val === null || val === undefined) return '';
            let str = String(val).trim();
            if (!str) return '';

            if (typeof decryptData === 'function') {
                try {
                    const decrypted = decryptData(str);
                    if (decrypted !== null && decrypted !== undefined) {
                        str = String(decrypted);
                    }
                } catch (e) {}
            }
            return str;
        };

        // 1. Lấy tổng số bản ghi từ CSDL
        const [totalResult] = await connection.execute('SELECT COUNT(*) as total FROM danh_sach_tai_san');
        const totalRecords = totalResult[0].total;

        // 2. Lấy toàn bộ dữ liệu từ DB để giải mã
        const [allRows] = await connection.execute('SELECT * FROM danh_sach_tai_san');

        // 3. Giải mã toàn bộ bản ghi
        const decryptedRows = allRows.map(item => ({
            ma_tai_san: safeServerDecrypt(item.ma_tai_san),
            don_vi: safeServerDecrypt(item.don_vi),
            ten_tai_san: safeServerDecrypt(item.ten_tai_san),
            nhom_tai_san: safeServerDecrypt(item.nhom_tai_san),
            nguyen_gia: safeServerDecrypt(item.nguyen_gia),
            hao_mon_luy_ke: safeServerDecrypt(item.hao_mon_luy_ke),
            gia_tri_con_lai: safeServerDecrypt(item.gia_tri_con_lai),
            ngay_dua_vao_sd: safeServerDecrypt(item.ngay_dua_vao_sd),
            trang_thai_sd: safeServerDecrypt(item.trang_thai_sd),
            trang_thai_qt: safeServerDecrypt(item.trang_thai_qt),
            bo_so: safeServerDecrypt(item.bo_so),
            can_bo_su_dung: safeServerDecrypt(item.can_bo_su_dung),
            phong_ban_quan_ly: safeServerDecrypt(item.phong_ban_quan_ly),
            so_serial: safeServerDecrypt(item.so_serial),
            hinh_anh: safeServerDecrypt(item.hinh_anh),
            import_at: safeServerDecrypt(item.import_at)
        }));

        // 4. LỌC DỮ LIỆU (SEARCH)
        let filteredData = decryptedRows;
        if (searchValue !== '') {
            filteredData = decryptedRows.filter(row => {
                return Object.values(row).some(val => 
                    String(val || '').toLowerCase().includes(searchValue)
                );
            });
        }

        // 5. SẮP XẾP DỮ LIỆU (SORT)
        filteredData.sort((a, b) => {
            let valA = a[sortField] !== undefined ? a[sortField] : '';
            let valB = b[sortField] !== undefined ? b[sortField] : '';

            // Sắp xếp số cho các trường giá trị tiền
            if (['nguyen_gia', 'hao_mon_luy_ke', 'gia_tri_con_lai'].includes(sortField)) {
                valA = Number(valA) || 0;
                valB = Number(valB) || 0;
            } else {
                valA = String(valA).toLowerCase();
                valB = String(valB).toLowerCase();
            }

            if (valA < valB) return orderDir === 'asc' ? -1 : 1;
            if (valA > valB) return orderDir === 'asc' ? 1 : -1;
            return 0;
        });

        const recordsFiltered = filteredData.length;

        // 6. PHÂN TRANG (PAGINATION) - BỔ SUNG XỬ LÝ LỰA CHỌN "TẤT CẢ" (length = -1)
        let pagedData = filteredData;

        // Chỉ tiến hành cắt mảng slice() khi length > 0 (ví dụ: 10, 25, 50, 100).
        // Ngược lại, nếu length === -1 ("Tất cả"), giữ nguyên toàn bộ mảng filteredData.
        if (length > 0) {
            const limitVal = parseInt(length);
            const offsetVal = Math.max(0, parseInt(start));
            pagedData = filteredData.slice(offsetVal, offsetVal + limitVal);
        }

        // 7. Trả kết quả JSON về cho Client
        return res.json({
            draw: draw,
            recordsTotal: totalRecords,
            recordsFiltered: recordsFiltered,
            data: pagedData
        });

    } catch (err) {
        console.error('Lỗi server_assets:', err);
        return res.status(500).json({ 
            success: false, 
            error: err.message || 'Lỗi xử lý server_assets!' 
        });
    }
}
if (action === 'server_assets2') {
    try {
        const draw = parseInt(req.query.draw) || 1;
        const start = parseInt(req.query.start) || 0;
        const length = parseInt(req.query.length) || 10;

        // A. Lấy từ khóa tìm kiếm (Search)
        let rawSearch = '';
        if (req.query.search) {
            if (typeof req.query.search === 'object') {
                rawSearch = req.query.search.value || '';
            } else if (typeof req.query.search === 'string') {
                rawSearch = req.query.search;
            }
        }
        if (!rawSearch && req.query['search[value]']) {
            rawSearch = req.query['search[value]'];
        }
        const searchValue = String(rawSearch).trim().toLowerCase();

        // B. Lấy vị trí cột và hướng sắp xếp (Order / Sort)
        let orderColIdx = 2; // Mặc định cột ma_tai_san
        let orderDir = 'desc';

        // Bóc tách linh hoạt các dạng query parameter mà Express parse
        if (req.query.order && req.query.order[0]) {
            orderColIdx = parseInt(req.query.order[0].column) || 0;
            orderDir = (req.query.order[0].dir || 'asc').toLowerCase();
        } else if (req.query['order[0][column]'] !== undefined) {
            orderColIdx = parseInt(req.query['order[0][column]']) || 0;
            orderDir = (req.query['order[0][dir]'] || 'asc').toLowerCase();
        }

        // Bản đồ ánh xạ Index cột sang tên trường Dữ liệu
        const fieldMap = [
            'stt',              // 0
            'hinh_anh',         // 1
            'ma_tai_san',       // 2
            'don_vi',           // 3
            'ten_tai_san',      // 4
            'nhom_tai_san',     // 5
            'nguyen_gia',       // 6
            'hao_mon_luy_ke',   // 7
            'gia_tri_con_lai',  // 8
            'ngay_dua_vao_sd',  // 9
            'trang_thai_sd',    // 10
            'trang_thai_qt',    // 11
            'bo_so',            // 12
            'can_bo_su_dung',   // 13
            'phong_ban_quan_ly',// 14
            'so_serial',        // 15
            'import_at'         // 16
        ];

        const sortField = fieldMap[orderColIdx] || 'ma_tai_san';

        // Helper giải mã an toàn ở Server-side
        const safeServerDecrypt = (val) => {
            if (val === null || val === undefined) return '';
            let str = String(val).trim();
            if (!str) return '';

            if (typeof decryptData === 'function') {
                try {
                    const decrypted = decryptData(str);
                    if (decrypted !== null && decrypted !== undefined) {
                        str = String(decrypted);
                    }
                } catch (e) {}
            }
            return str;
        };

        // 1. Lấy tổng số bản ghi từ CSDL
        const [totalResult] = await connection.execute('SELECT COUNT(*) as total FROM danh_sach_tai_san');
        const totalRecords = totalResult[0].total;

        // 2. Lấy toàn bộ dữ liệu từ DB để giải mã
        const [allRows] = await connection.execute('SELECT * FROM danh_sach_tai_san');

        // 3. Giải mã toàn bộ bản ghi
        const decryptedRows = allRows.map(item => ({
            ma_tai_san: safeServerDecrypt(item.ma_tai_san),
            don_vi: safeServerDecrypt(item.don_vi),
            ten_tai_san: safeServerDecrypt(item.ten_tai_san),
            nhom_tai_san: safeServerDecrypt(item.nhom_tai_san),
            nguyen_gia: safeServerDecrypt(item.nguyen_gia),
            hao_mon_luy_ke: safeServerDecrypt(item.hao_mon_luy_ke),
            gia_tri_con_lai: safeServerDecrypt(item.gia_tri_con_lai),
            ngay_dua_vao_sd: safeServerDecrypt(item.ngay_dua_vao_sd),
            trang_thai_sd: safeServerDecrypt(item.trang_thai_sd),
            trang_thai_qt: safeServerDecrypt(item.trang_thai_qt),
            bo_so: safeServerDecrypt(item.bo_so),
            can_bo_su_dung: safeServerDecrypt(item.can_bo_su_dung),
            phong_ban_quan_ly: safeServerDecrypt(item.phong_ban_quan_ly),
            so_serial: safeServerDecrypt(item.so_serial),
            hinh_anh: safeServerDecrypt(item.hinh_anh),
            import_at: safeServerDecrypt(item.import_at)
        }));

        // 4. LỌC DỮ LIỆU (SEARCH)
        let filteredData = decryptedRows;
        if (searchValue !== '') {
            filteredData = decryptedRows.filter(row => {
                return Object.values(row).some(val => 
                    String(val || '').toLowerCase().includes(searchValue)
                );
            });
        }

        // 5. SẮP XẾP DỮ LIỆU (SORT)
        filteredData.sort((a, b) => {
            let valA = a[sortField] !== undefined ? a[sortField] : '';
            let valB = b[sortField] !== undefined ? b[sortField] : '';

            // Sắp xếp số cho các trường giá trị tiền
            if (['nguyen_gia', 'hao_mon_luy_ke', 'gia_tri_con_lai'].includes(sortField)) {
                valA = Number(valA) || 0;
                valB = Number(valB) || 0;
            } else {
                valA = String(valA).toLowerCase();
                valB = String(valB).toLowerCase();
            }

            if (valA < valB) return orderDir === 'asc' ? -1 : 1;
            if (valA > valB) return orderDir === 'asc' ? 1 : -1;
            return 0;
        });

        const recordsFiltered = filteredData.length;

        // 6. PHÂN TRANG (PAGINATION)
        const limitVal = Math.max(1, parseInt(length));
        const offsetVal = Math.max(0, parseInt(start));
        const pagedData = filteredData.slice(offsetVal, offsetVal + limitVal);

        // 7. Trả kết quả JSON về cho Client
        return res.json({
            draw: draw,
            recordsTotal: totalRecords,
            recordsFiltered: recordsFiltered,
            data: pagedData
        });

    } catch (err) {
        console.error('Lỗi server_assets:', err);
        return res.status(500).json({ 
            success: false, 
            error: err.message || 'Lỗi xử lý server_assets!' 
        });
    }
}
        // 2. PHÂN TRANG DATATABLE DANH MỤC TÀI SẢN
        if (action === 'server_assets1') {
            const draw = parseInt(req.query.draw) || 1;
            const start = parseInt(req.query.start) || 0;
            const length = parseInt(req.query.length) || 10;
            const searchValue = req.query.search && req.query.search.value ? req.query.search.value.trim() : '';

            let baseWhereClause = '';
            let searchParams = [];

            if (searchValue) {
                baseWhereClause = ' WHERE ma_tai_san LIKE ? OR ten_tai_san LIKE ? OR phong_ban_quan_ly LIKE ?';
                const searchParam = '%' + searchValue + '%';
                searchParams = [searchParam, searchParam, searchParam];
            }

            const [totalResult] = await connection.execute('SELECT COUNT(*) as total FROM danh_sach_tai_san');
            const totalRecords = totalResult[0].total;

            const countQuery = 'SELECT COUNT(*) as total FROM danh_sach_tai_san' + baseWhereClause;
            const [filteredResult] = await connection.execute(countQuery, searchParams);
            const recordsFiltered = filteredResult[0].total;

            const limitVal = Math.max(1, parseInt(length));
            const offsetVal = Math.max(0, parseInt(start));

            const dataQuery = 'SELECT * FROM danh_sach_tai_san' + baseWhereClause + ' ORDER BY ma_tai_san DESC LIMIT ? OFFSET ?';
            const [rows] = await connection.execute(dataQuery, [...searchParams, limitVal, offsetVal]);

            return res.json({
                draw: draw,
                recordsTotal: totalRecords,
                recordsFiltered: recordsFiltered,
                data: rows
            });
        }
        if (action === 'server_history') {
    try {
        const draw = parseInt(req.query.draw) || 1;
        const start = parseInt(req.query.start) || 0;
        const length = parseInt(req.query.length) || 10;
        const selectedDotId = req.query.dot_id ? String(req.query.dot_id).trim() : '';

        // A. Lấy từ khóa tìm kiếm (Search)
        let rawSearch = '';
        if (req.query.search) {
            if (typeof req.query.search === 'object') {
                rawSearch = req.query.search.value || '';
            } else if (typeof req.query.search === 'string') {
                rawSearch = req.query.search;
            }
        }
        if (!rawSearch && req.query['search[value]']) {
            rawSearch = req.query['search[value]'];
        }
        const searchValue = String(rawSearch).trim().toLowerCase();

        // B. Lấy thông tin Cột và Hướng sắp xếp (Order / Sort)
        let orderColIdx = 0;
        let orderDir = 'desc';

        if (req.query.order && req.query.order[0]) {
            orderColIdx = parseInt(req.query.order[0].column) || 0;
            orderDir = (req.query.order[0].dir || 'desc').toLowerCase();
        } else if (req.query['order[0][column]'] !== undefined) {
            orderColIdx = parseInt(req.query['order[0][column]']) || 0;
            orderDir = (req.query['order[0][dir]'] || 'desc').toLowerCase();
        }

        const fieldMap = [
            'id', 'dotName', 'tsId', 'tsName', 'phong_ban', 
            'so_serial', 'nguoiKK', 'ket_qua_kk', 'phuong_an_xl', 
            'tep_dinh_kem', 'thoiGian', 'ghiChu'
        ];
        const sortField = fieldMap[orderColIdx] || 'id';

        // Helper giải mã an toàn ở Server-side
        const safeServerDecrypt = (val) => {
            if (val === null || val === undefined) return '';
            let str = String(val).trim();
            if (!str) return '';

            if (typeof decryptData === 'function') {
                try {
                    const decrypted = decryptData(str);
                    if (decrypted !== null && decrypted !== undefined) {
                        str = String(decrypted);
                    }
                } catch (e) {}
            }
            return str;
        };

        // 1. Lấy dữ liệu từ DB
        const [allRows] = await connection.execute('SELECT * FROM lich_su_kk ORDER BY id DESC');
        const [allDots] = await connection.execute('SELECT id, name, active FROM dot_kiem_ke');

        // 2. Tạo Map đợt kiểm kê - GIẢI MÃ CỘT d.name TẠI ĐÂY
        const dotMap = new Map();
        allDots.forEach(d => {
            // Giải mã tên đợt kiểm kê
            const decDotName = safeServerDecrypt(d.name) || d.name || '';
            const cleanId = String(d.id).trim();
            
            dotMap.set(cleanId, { 
                id: cleanId,
                name: decDotName, 
                active: d.active 
            });
        });

        // 3. Giải mã toàn bộ bản ghi lịch sử
        const decryptedRows = allRows.map(row => {
            // Giải mã dotId bị mã hóa trong bảng lich_su_kk
            const decDotId = safeServerDecrypt(row.dotId).toString().trim();
            
            // Lấy thông tin đợt kiểm kê từ Map
            const dotInfo = dotMap.get(decDotId) || dotMap.get(String(row.dotId).trim());

            // Tên đợt đã giải mã hoàn chỉnh
            const finalDotName = dotInfo ? dotInfo.name : (decDotId ? `Đợt ${decDotId}` : 'Chưa xác định');

            return {
                id: row.id,
                tsId: safeServerDecrypt(row.tsId),
                tsName: safeServerDecrypt(row.tsName),
                phong_ban: safeServerDecrypt(row.phong_ban),
                so_serial: safeServerDecrypt(row.so_serial),
                nguoiKK: safeServerDecrypt(row.nguoiKK),
                ket_qua_kk: safeServerDecrypt(row.ket_qua_kk),
                phuong_an_xl: safeServerDecrypt(row.phuong_an_xl),
                ghiChu: safeServerDecrypt(row.ghiChu),
                tep_dinh_kem: safeServerDecrypt(row.tep_dinh_kem),
                thoiGian: safeServerDecrypt(row.thoiGian),
                created_at: safeServerDecrypt(row.created_at),
                dotId: decDotId,
                realDotId: decDotId,
                dotName: finalDotName, // <-- Hiển thị tên đợt tiếng Việt đã giải mã
                dotActive: dotInfo ? dotInfo.active : null
            };
        });

        const totalRecords = decryptedRows.length;

        // 4. LỌC DỮ LIỆU (Filter theo dot_id & Search)
        let filteredRows = decryptedRows;

        if (selectedDotId) {
            filteredRows = filteredRows.filter(row => 
                String(row.realDotId) === selectedDotId || String(row.dotId) === selectedDotId
            );
        }

        if (searchValue !== '') {
            filteredRows = filteredRows.filter(row => {
                return Object.values(row).some(val => 
                    String(val || '').toLowerCase().includes(searchValue)
                );
            });
        }

        // 5. SẮP XẾP DỮ LIỆU
        filteredRows.sort((a, b) => {
            let valA = a[sortField] !== undefined ? a[sortField] : '';
            let valB = b[sortField] !== undefined ? b[sortField] : '';

            if (sortField === 'id') {
                valA = Number(valA) || 0;
                valB = Number(valB) || 0;
            } else {
                valA = String(valA).toLowerCase();
                valB = String(valB).toLowerCase();
            }

            if (valA < valB) return orderDir === 'asc' ? -1 : 1;
            if (valA > valB) return orderDir === 'asc' ? 1 : -1;
            return 0;
        });

        const recordsFiltered = filteredRows.length;

        // 6. PHÂN TRANG (PAGINATION) - XỬ LÝ "TẤT CẢ" (length = -1 HOẶC < 0)
        let pagedData = filteredRows;
        
        if (length > 0) {
            const limitVal = parseInt(length);
            const offsetVal = Math.max(0, parseInt(start));
            pagedData = filteredRows.slice(offsetVal, offsetVal + limitVal);
        }

        // 7. TRẢ KẾT QUẢ DATATABLES
        return res.json({
            draw: draw,
            recordsTotal: totalRecords,
            recordsFiltered: recordsFiltered,
            data: pagedData
        });

    } catch (err) {
        console.error('Lỗi server_history:', err);
        return res.status(500).json({ 
            success: false, 
            error: err.message || 'Lỗi xử lý server_history!' 
        });
    }
}
        // PHÂN TRANG DATATABLE LỊCH SỬ KIỂM KÊ (SỬA CHUẨN GIỐNG SERVER_ASSETS)
if (action === 'server_history2') {
    try {
        const draw = parseInt(req.query.draw) || 1;
        const start = parseInt(req.query.start) || 0;
        const length = parseInt(req.query.length) || 10;
        const selectedDotId = req.query.dot_id ? String(req.query.dot_id).trim() : '';

        // A. Lấy từ khóa tìm kiếm (Search)
        let rawSearch = '';
        if (req.query.search) {
            if (typeof req.query.search === 'object') {
                rawSearch = req.query.search.value || '';
            } else if (typeof req.query.search === 'string') {
                rawSearch = req.query.search;
            }
        }
        if (!rawSearch && req.query['search[value]']) {
            rawSearch = req.query['search[value]'];
        }
        const searchValue = String(rawSearch).trim().toLowerCase();

        // B. Lấy thông tin Cột và Hướng sắp xếp (Order / Sort)
        let orderColIdx = 0;
        let orderDir = 'desc';

        if (req.query.order && req.query.order[0]) {
            orderColIdx = parseInt(req.query.order[0].column) || 0;
            orderDir = (req.query.order[0].dir || 'desc').toLowerCase();
        } else if (req.query['order[0][column]'] !== undefined) {
            orderColIdx = parseInt(req.query['order[0][column]']) || 0;
            orderDir = (req.query['order[0][dir]'] || 'desc').toLowerCase();
        }

        const fieldMap = [
            'id', 'dotName', 'tsId', 'tsName', 'phong_ban', 
            'so_serial', 'nguoiKK', 'ket_qua_kk', 'phuong_an_xl', 
            'tep_dinh_kem', 'thoiGian', 'ghiChu'
        ];
        const sortField = fieldMap[orderColIdx] || 'id';

        // Helper giải mã an toàn ở Server-side
        const safeServerDecrypt = (val) => {
            if (val === null || val === undefined) return '';
            let str = String(val).trim();
            if (!str) return '';

            if (typeof decryptData === 'function') {
                try {
                    const decrypted = decryptData(str);
                    if (decrypted !== null && decrypted !== undefined) {
                        str = String(decrypted);
                    }
                } catch (e) {}
            }
            return str;
        };

        // 1. Lấy dữ liệu từ DB
        const [allRows] = await connection.execute('SELECT * FROM lich_su_kk ORDER BY id DESC');
        const [allDots] = await connection.execute('SELECT id, name, active FROM dot_kiem_ke');

        // 2. Tạo Map đợt kiểm kê - GIẢI MÃ CỘT d.name TẠI ĐÂY
        const dotMap = new Map();
        allDots.forEach(d => {
            // Giải mã tên đợt kiểm kê
            const decDotName = safeServerDecrypt(d.name) || d.name || '';
            const cleanId = String(d.id).trim();
            
            dotMap.set(cleanId, { 
                id: cleanId,
                name: decDotName, 
                active: d.active 
            });
        });

        // 3. Giải mã toàn bộ bản ghi lịch sử
        const decryptedRows = allRows.map(row => {
            // Giải mã dotId bị mã hóa trong bảng lich_su_kk
            const decDotId = safeServerDecrypt(row.dotId).toString().trim();
            
            // Lấy thông tin đợt kiểm kê từ Map
            const dotInfo = dotMap.get(decDotId) || dotMap.get(String(row.dotId).trim());

            // Tên đợt đã giải mã hoàn chỉnh
            const finalDotName = dotInfo ? dotInfo.name : (decDotId ? `Đợt ${decDotId}` : 'Chưa xác định');

            return {
                id: row.id,
                tsId: safeServerDecrypt(row.tsId),
                tsName: safeServerDecrypt(row.tsName),
                phong_ban: safeServerDecrypt(row.phong_ban),
                so_serial: safeServerDecrypt(row.so_serial),
                nguoiKK: safeServerDecrypt(row.nguoiKK),
                ket_qua_kk: safeServerDecrypt(row.ket_qua_kk),
                phuong_an_xl: safeServerDecrypt(row.phuong_an_xl),
                ghiChu: safeServerDecrypt(row.ghiChu),
                tep_dinh_kem: safeServerDecrypt(row.tep_dinh_kem),
                thoiGian: safeServerDecrypt(row.thoiGian),
                created_at: safeServerDecrypt(row.created_at),
                dotId: decDotId,
                realDotId: decDotId,
                dotName: finalDotName, // <-- Hiển thị tên đợt tiếng Việt đã giải mã
                dotActive: dotInfo ? dotInfo.active : null
            };
        });

        const totalRecords = decryptedRows.length;

        // 4. LỌC DỮ LIỆU (Filter theo dot_id & Search)
        let filteredRows = decryptedRows;

        if (selectedDotId) {
            filteredRows = filteredRows.filter(row => 
                String(row.realDotId) === selectedDotId || String(row.dotId) === selectedDotId
            );
        }

        if (searchValue !== '') {
            filteredRows = filteredRows.filter(row => {
                return Object.values(row).some(val => 
                    String(val || '').toLowerCase().includes(searchValue)
                );
            });
        }

        // 5. SẮP XẾP DỮ LIỆU
        filteredRows.sort((a, b) => {
            let valA = a[sortField] !== undefined ? a[sortField] : '';
            let valB = b[sortField] !== undefined ? b[sortField] : '';

            if (sortField === 'id') {
                valA = Number(valA) || 0;
                valB = Number(valB) || 0;
            } else {
                valA = String(valA).toLowerCase();
                valB = String(valB).toLowerCase();
            }

            if (valA < valB) return orderDir === 'asc' ? -1 : 1;
            if (valA > valB) return orderDir === 'asc' ? 1 : -1;
            return 0;
        });

        const recordsFiltered = filteredRows.length;

        // 6. PHÂN TRANG (PAGINATION)
        const limitVal = Math.max(1, parseInt(length));
        const offsetVal = Math.max(0, parseInt(start));
        const pagedData = filteredRows.slice(offsetVal, offsetVal + limitVal);

        // 7. TRẢ KẾT QUẢ DATATABLES
        return res.json({
            draw: draw,
            recordsTotal: totalRecords,
            recordsFiltered: recordsFiltered,
            data: pagedData
        });

    } catch (err) {
        console.error('Lỗi server_history:', err);
        return res.status(500).json({ 
            success: false, 
            error: err.message || 'Lỗi xử lý server_history!' 
        });
    }
}
        // 3. PHÂN TRANG DATATABLE LỊCH SỬ KIỂM KÊ
        if (action === 'server_history1') {
            const draw = parseInt(req.query.draw) || 1;
            const start = parseInt(req.query.start) || 0;
            const length = parseInt(req.query.length) || 10;
            const selectedDotId = req.query.dot_id ? String(req.query.dot_id).trim() : '';

            const [allRows] = await connection.execute('SELECT * FROM lich_su_kk ORDER BY id DESC');
            const [allDots] = await connection.execute('SELECT id, name, active FROM dot_kiem_ke');

            const dotMap = new Map();
            allDots.forEach(d => {
                dotMap.set(String(d.id), { name: d.name, active: d.active });
            });

            const processedRows = allRows.map(row => {
                const decryptedDotId = (decryptData(row.dotId) || row.dotId || '').toString().trim();
                const dotInfo = dotMap.get(decryptedDotId) || dotMap.get(String(row.dotId).trim());

                return {
                    ...row,
                    realDotId: decryptedDotId,
                    dotName: dotInfo ? dotInfo.name : null,
                    dotActive: dotInfo ? dotInfo.active : null
                };
            });

            let filteredRows = processedRows;
            if (selectedDotId) {
                filteredRows = processedRows.filter(row => 
                    row.realDotId === selectedDotId || String(row.dotId).trim() === selectedDotId
                );
            }

            const totalRecords = processedRows.length;
            const recordsFiltered = filteredRows.length;
            const paginatedRows = filteredRows.slice(start, start + length);

            return res.json({
                draw: draw,
                recordsTotal: totalRecords,
                recordsFiltered: recordsFiltered,
                data: paginatedRows
            });
        }

        // 4. LƯU TỪNG TÀI SẢN LẺ (LOG: CREATE / UPDATE)
        if (action === 'save_asset' && req.method === 'POST') {
            const { 
                ma_tai_san, don_vi, ten_tai_san, nhom_tai_san, 
                nguyen_gia, hao_mon_luy_ke, gia_tri_con_lai, 
                ngay_dua_vao_sd, trang_thai_sd, trang_thai_qt, bo_so, 
                can_bo_su_dung, phong_ban_quan_ly, so_serial, hinh_anh, import_at,
                duplicateAction, currentUser 
            } = req.body;

            if (!ma_tai_san || !ten_tai_san || !phong_ban_quan_ly) {
                return res.status(400).json({ success: false, error: 'Thiếu trường bắt buộc!' });
            }

            const decryptedNewMaTS = decryptData(ma_tai_san).toString().trim();
            const [allAssets] = await connection.execute('SELECT * FROM danh_sach_tai_san');

            let matchedExistingRow = null;
            for (let row of allAssets) {
                if (decryptData(row.ma_tai_san).toString().trim() === decryptedNewMaTS) {
                    matchedExistingRow = row; 
                    break;
                }
            }

            const fullNewDataPlain = {
                ma_tai_san: decryptedNewMaTS,
                don_vi: decryptData(don_vi) || don_vi || '',
                ten_tai_san: decryptData(ten_tai_san) || ten_tai_san || '',
                nhom_tai_san: decryptData(nhom_tai_san) || nhom_tai_san || '',
                nguyen_gia: decryptData(nguyen_gia) || nguyen_gia || 0,
                hao_mon_luy_ke: decryptData(hao_mon_luy_ke) || hao_mon_luy_ke || 0,
                gia_tri_con_lai: decryptData(gia_tri_con_lai) || gia_tri_con_lai || 0,
                ngay_dua_vao_sd: decryptData(ngay_dua_vao_sd) || ngay_dua_vao_sd || '',
                trang_thai_sd: decryptData(trang_thai_sd) || trang_thai_sd || '',
                trang_thai_qt: decryptData(trang_thai_qt) || trang_thai_qt || '',
                bo_so: decryptData(bo_so) || bo_so || '',
                can_bo_su_dung: decryptData(can_bo_su_dung) || can_bo_su_dung || '',
                phong_ban_quan_ly: decryptData(phong_ban_quan_ly) || phong_ban_quan_ly || '',
                so_serial: decryptData(so_serial) || so_serial || '',
                hinh_anh: decryptData(hinh_anh) || hinh_anh || '',
                import_at: decryptData(import_at) || import_at || ''
            };

            if (matchedExistingRow) {
                if (duplicateAction === 'skip') {
                    return res.json({ success: true, skipped: true });
                }

                await connection.execute(
                    'UPDATE danh_sach_tai_san SET don_vi = ?, ten_tai_san = ?, nhom_tai_san = ?, nguyen_gia = ?, hao_mon_luy_ke = ?, gia_tri_con_lai = ?, ngay_dua_vao_sd = ?, trang_thai_sd = ?, trang_thai_qt = ?, bo_so = ?, can_bo_su_dung = ?, phong_ban_quan_ly = ?, so_serial = ?, hinh_anh = ?, import_at = ? WHERE ma_tai_san = ?',
                    [don_vi, ten_tai_san, nhom_tai_san, nguyen_gia, hao_mon_luy_ke, gia_tri_con_lai, ngay_dua_vao_sd, trang_thai_sd, trang_thai_qt, bo_so, can_bo_su_dung, phong_ban_quan_ly, so_serial, hinh_anh, import_at, matchedExistingRow.ma_tai_san]
                );

                await logAssetAction(connection, {
                    ts_id: decryptedNewMaTS,
                    action_type: 'UPDATE',
                    performed_by: currentUser || 'Hệ thống',
                    old_data: decryptObjectFields(matchedExistingRow),
                    new_data: fullNewDataPlain,
                    note: 'Cập nhật toàn bộ thông tin tài sản'
                });

                return res.json({ success: true, message: 'Cập nhật thành công!' });
            } else {
                await connection.execute(
                    'INSERT INTO danh_sach_tai_san (ma_tai_san, don_vi, ten_tai_san, nhom_tai_san, nguyen_gia, hao_mon_luy_ke, gia_tri_con_lai, ngay_dua_vao_sd, trang_thai_sd, trang_thai_qt, bo_so, can_bo_su_dung, phong_ban_quan_ly, so_serial, hinh_anh, import_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                    [ma_tai_san, don_vi, ten_tai_san, nhom_tai_san, nguyen_gia, hao_mon_luy_ke, gia_tri_con_lai, ngay_dua_vao_sd, trang_thai_sd, trang_thai_qt, bo_so, can_bo_su_dung, phong_ban_quan_ly, so_serial, hinh_anh, import_at]
                );

                await logAssetAction(connection, {
                    ts_id: decryptedNewMaTS,
                    action_type: 'CREATE',
                    performed_by: currentUser || 'Hệ thống',
                    old_data: null,
                    new_data: fullNewDataPlain,
                    note: 'Thêm mới tài sản vào hệ thống'
                });

                return res.json({ success: true, message: 'Thêm mới thành công!' });
            }
        }

        // 4.1. LƯU TÀI SẢN THEO LÔ (LOG: CREATE / UPDATE BATCH)
        if (action === 'save_asset_batch' && req.method === 'POST') {
            const { payloads, duplicateAction, currentUser } = req.body;

            if (!payloads || !Array.isArray(payloads) || payloads.length === 0) {
                return res.status(400).json({ success: false, error: 'Không có dữ liệu hợp lệ để lưu theo lô!' });
            }

            let successCount = 0;
            let skipCount = 0;
            let batchErrors = [];

            const [allAssets] = await connection.execute('SELECT * FROM danh_sach_tai_san');

            for (let i = 0; i < payloads.length; i++) {
                const p = payloads[i];
                const { 
                    ma_tai_san, don_vi, ten_tai_san, nhom_tai_san, 
                    nguyen_gia, hao_mon_luy_ke, gia_tri_con_lai, 
                    ngay_dua_vao_sd, trang_thai_sd, trang_thai_qt, bo_so, 
                    can_bo_su_dung, phong_ban_quan_ly, so_serial, hinh_anh, import_at 
                } = p;

                if (!ma_tai_san || !ten_tai_san || !phong_ban_quan_ly) {
                    batchErrors.push('Dòng ' + (i + 1) + ': Thiếu trường bắt buộc.');
                    continue;
                }

                const decryptedNewMaTS = decryptData(ma_tai_san).toString().trim();
                let matchedExistingRow = null;
                for (let row of allAssets) {
                    if (decryptData(row.ma_tai_san).toString().trim() === decryptedNewMaTS) {
                        matchedExistingRow = row; 
                        break;
                    }
                }

                const fullItemNewPlain = {
                    ma_tai_san: decryptedNewMaTS,
                    don_vi: decryptData(don_vi) || don_vi || '',
                    ten_tai_san: decryptData(ten_tai_san) || ten_tai_san || '',
                    nhom_tai_san: decryptData(nhom_tai_san) || nhom_tai_san || '',
                    nguyen_gia: decryptData(nguyen_gia) || nguyen_gia || 0,
                    hao_mon_luy_ke: decryptData(hao_mon_luy_ke) || hao_mon_luy_ke || 0,
                    gia_tri_con_lai: decryptData(gia_tri_con_lai) || gia_tri_con_lai || 0,
                    ngay_dua_vao_sd: decryptData(ngay_dua_vao_sd) || ngay_dua_vao_sd || '',
                    trang_thai_sd: decryptData(trang_thai_sd) || trang_thai_sd || '',
                    trang_thai_qt: decryptData(trang_thai_qt) || trang_thai_qt || '',
                    bo_so: decryptData(bo_so) || bo_so || '',
                    can_bo_su_dung: decryptData(can_bo_su_dung) || can_bo_su_dung || '',
                    phong_ban_quan_ly: decryptData(phong_ban_quan_ly) || phong_ban_quan_ly || '',
                    so_serial: decryptData(so_serial) || so_serial || '',
                    hinh_anh: decryptData(hinh_anh) || hinh_anh || '',
                    import_at: decryptData(import_at) || import_at || ''
                };

                if (matchedExistingRow) {
                    if (duplicateAction === 'skip') {
                        skipCount++;
                        continue;
                    }

                    if (duplicateAction === 'update' || !duplicateAction) {
                        try {
                            await connection.execute(
                                'UPDATE danh_sach_tai_san SET don_vi = ?, ten_tai_san = ?, nhom_tai_san = ?, nguyen_gia = ?, hao_mon_luy_ke = ?, gia_tri_con_lai = ?, ngay_dua_vao_sd = ?, trang_thai_sd = ?, trang_thai_qt = ?, bo_so = ?, can_bo_su_dung = ?, phong_ban_quan_ly = ?, so_serial = ?, hinh_anh = ?, import_at = ? WHERE ma_tai_san = ?',
                                [don_vi, ten_tai_san, nhom_tai_san, nguyen_gia, hao_mon_luy_ke, gia_tri_con_lai, ngay_dua_vao_sd, trang_thai_sd, trang_thai_qt, bo_so, can_bo_su_dung, phong_ban_quan_ly, so_serial, hinh_anh, import_at, matchedExistingRow.ma_tai_san]
                            );
                            successCount++;

                            await logAssetAction(connection, {
                                ts_id: decryptedNewMaTS,
                                action_type: 'UPDATE',
                                performed_by: currentUser || 'Hệ thống (Import)',
                                old_data: decryptObjectFields(matchedExistingRow),
                                new_data: fullItemNewPlain,
                                note: 'Cập nhật tài sản qua Import Excel theo lô'
                            });
                        } catch (updateErr) {
                            batchErrors.push('Lỗi cập nhật mã ' + decryptedNewMaTS + ': ' + updateErr.message);
                        }
                    }
                } else {
                    try {
                        await connection.execute(
                            'INSERT INTO danh_sach_tai_san (ma_tai_san, don_vi, ten_tai_san, nhom_tai_san, nguyen_gia, hao_mon_luy_ke, gia_tri_con_lai, ngay_dua_vao_sd, trang_thai_sd, trang_thai_qt, bo_so, can_bo_su_dung, phong_ban_quan_ly, so_serial, hinh_anh, import_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                            [ma_tai_san, don_vi, ten_tai_san, nhom_tai_san, nguyen_gia, hao_mon_luy_ke, gia_tri_con_lai, ngay_dua_vao_sd, trang_thai_sd, trang_thai_qt, bo_so, can_bo_su_dung, phong_ban_quan_ly, so_serial, hinh_anh, import_at]
                        );
                        successCount++;
                        allAssets.push({ ma_tai_san, ...p });

                        await logAssetAction(connection, {
                            ts_id: decryptedNewMaTS,
                            action_type: 'CREATE',
                            performed_by: currentUser || 'Hệ thống (Import)',
                            old_data: null,
                            new_data: fullItemNewPlain,
                            note: 'Thêm mới tài sản qua Import Excel theo lô'
                        });
                    } catch (insertErr) {
                        batchErrors.push('Lỗi thêm mới mã ' + decryptedNewMaTS + ': ' + insertErr.message);
                    }
                }
            }

            return res.json({ success: true, successCount, skipCount, errors: batchErrors });
        }

        // 5. XÓA TÀI SẢN (LOG: DELETE)
        if (action === 'delete_asset' && req.method === 'POST') {
            const { ma_tai_san, currentUser } = req.body;

            if (!ma_tai_san) {
                return res.status(400).json({ success: false, error: 'Thiếu mã tài sản cần xóa!' });
            }

            const targetMaTS = decryptData(ma_tai_san).toString().trim();
            const [allAssets] = await connection.execute('SELECT * FROM danh_sach_tai_san');

            let matchedDbRow = null;
            for (let row of allAssets) {
                let decMa = decryptData(row.ma_tai_san).toString().trim();
                if (decMa === targetMaTS || row.ma_tai_san === targetMaTS) {
                    matchedDbRow = row;
                    break;
                }
            }

            if (!matchedDbRow) {
                return res.status(404).json({ success: false, error: 'Không tìm thấy mã tài sản cần xóa trong CSDL!' });
            }

            const [result] = await connection.execute('DELETE FROM danh_sach_tai_san WHERE ma_tai_san = ?', [matchedDbRow.ma_tai_san]);

            if (result.affectedRows > 0) {
                await logAssetAction(connection, {
                    ts_id: targetMaTS,
                    action_type: 'DELETE',
                    performed_by: currentUser || 'Hệ thống',
                    old_data: decryptObjectFields(matchedDbRow),
                    new_data: null,
                    note: 'Xóa tài sản khỏi danh mục'
                });

                return res.json({ success: true, message: 'Đã xóa tài sản thành công!' });
            } else {
                return res.status(500).json({ success: false, error: 'Xóa thất bại, không có dòng nào bị ảnh hưởng!' });
            }
        }

        // 6. GHI NHẬN LỊCH SỬ QR (LOG: AUDIT)
        if (action === 'history' && req.method === 'POST') {
            const { 
                tsId, phong_ban, so_serial, nguoiKK, ghiChu, 
                dotId, ket_qua_kk, phuong_an_xl, tep_dinh_kem, thoiGian, tsName 
            } = req.body;

            if (!dotId || !tsId) {
                return res.status(400).json({ success: false, error: 'Thiếu thông tin Đợt kiểm kê hoặc Mã tài sản!' });
            }

            const rawTargetDotId = decryptData(dotId).toString().trim();
            const rawTargetTsId = decryptData(tsId).toString().trim();

            const [allHistories] = await connection.execute('SELECT dotId, tsId FROM lich_su_kk');

            let isDuplicate = false;
            for (let row of allHistories) {
                const dbDotIdDecrypted = decryptData(row.dotId).toString().trim();
                const dbTsIdDecrypted = decryptData(row.tsId).toString().trim();

                if (dbDotIdDecrypted === rawTargetDotId && dbTsIdDecrypted === rawTargetTsId) {
                    isDuplicate = true;
                    break;
                }
            }

            if (isDuplicate) {
                return res.status(200).json({ 
                    success: false, 
                    error: 'Tài sản [' + rawTargetTsId + '] đã được kiểm kê trong đợt này!' 
                });
            }

            const decPhongBan = decryptData(phong_ban) || '';
            const decSerial = decryptData(so_serial) || '';
            const decNguoiKK = decryptData(nguoiKK) || '';
            const decGhiChu = decryptData(ghiChu) || '';
            const decKetQua = decryptData(ket_qua_kk || 'Khớp danh mục') || 'Khớp danh mục';
            const decPhuongAn = decryptData(phuong_an_xl || 'Giữ nguyên') || 'Giữ nguyên';
            const decTepDinhKem = decryptData(tep_dinh_kem || '') || '';
            const decThoiGian = decryptData(thoiGian) || '';
            const decTsName = decryptData(tsName) || '';

            const encTsId = encryptData(rawTargetTsId);
            const encPhongBan = encryptData(decPhongBan);
            const encSerial = encryptData(decSerial);
            const encNguoiKK = encryptData(decNguoiKK);
            const encGhiChu = encryptData(decGhiChu);
            const encDotId = encryptData(rawTargetDotId);
            const encKetQua = encryptData(decKetQua);
            const encPhuongAn = encryptData(decPhuongAn);
            const encTepDinhKem = encryptData(decTepDinhKem);
            const encThoiGian = encryptData(decThoiGian);
            const encTsName = encryptData(decTsName);

            await connection.execute(
                'INSERT INTO lich_su_kk (tsId, phong_ban, so_serial, nguoiKK, ghiChu, dotId, ket_qua_kk, phuong_an_xl, tep_dinh_kem, thoiGian, tsName) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [encTsId, encPhongBan, encSerial, encNguoiKK, encGhiChu, encDotId, encKetQua, encPhuongAn, encTepDinhKem, encThoiGian, encTsName]
            );

            await logAssetAction(connection, {
                ts_id: rawTargetTsId,
                action_type: 'AUDIT',
                performed_by: decNguoiKK || 'Cán bộ kiểm kê',
                old_data: null,
                new_data: { 
                    dotId: rawTargetDotId, 
                    tsId: rawTargetTsId,
                    tsName: decTsName,
                    phong_ban: decPhongBan,
                    so_serial: decSerial,
                    ket_qua_kk: decKetQua, 
                    phuong_an_xl: decPhuongAn,
                    nguoiKK: decNguoiKK,
                    ghiChu: decGhiChu,
                    tep_dinh_kem: decTepDinhKem,
                    thoiGian: decThoiGian
                },
                note: 'Thực hiện kiểm kê tài sản cho đợt ID [' + rawTargetDotId + ']'
            });

            return res.json({ success: true, message: 'Đã ghi nhận lịch sử kiểm kê!' });
        }
        // 6.1. IMPORT LỊCH SỬ KIỂM KÊ THEO LÔ (LOG: AUDIT)
        if (action === 'import_history_batch' && req.method === 'POST') {
            const { payloads, currentUser } = req.body;

            if (!payloads || !Array.isArray(payloads) || payloads.length === 0) {
                return res.status(400).json({ success: false, error: 'Không có dữ liệu hợp lệ để import lịch sử kiểm kê!' });
            }

            let successCount = 0;
            let duplicateCount = 0;
            let batchErrors = [];

            const [allHistories] = await connection.execute('SELECT dotId, tsId FROM lich_su_kk');
            const existingPairs = new Set();
            for (const row of allHistories) {
                const dbDotId = decryptData(row.dotId).toString().trim();
                const dbTsId = decryptData(row.tsId).toString().trim();
                if (dbDotId && dbTsId) {
                    existingPairs.add(`${dbDotId}|||${dbTsId}`);
                }
            }

            for (let i = 0; i < payloads.length; i++) {
                const p = payloads[i] || {};
                const {
                    tsId, phong_ban, so_serial, nguoiKK, ghiChu,
                    dotId, ket_qua_kk, phuong_an_xl, tep_dinh_kem, thoiGian, thoi_gian, tsName
                } = p;

                if (!dotId || !tsId) {
                    batchErrors.push('Dòng ' + (i + 1) + ': Thiếu thông tin Đợt kiểm kê hoặc Mã tài sản.');
                    continue;
                }

                const rawTargetDotId = decryptData(dotId).toString().trim();
                const rawTargetTsId = decryptData(tsId).toString().trim();
                const pairKey = `${rawTargetDotId}|||${rawTargetTsId}`;

                if (existingPairs.has(pairKey)) {
                    duplicateCount++;
                    batchErrors.push('Dòng ' + (i + 1) + ' [Mã: ' + rawTargetTsId + ']: Đã được kiểm kê trong đợt này.');
                    continue;
                }

                const decPhongBan = decryptData(phong_ban) || '';
                const decSerial = decryptData(so_serial) || '';
                const decNguoiKK = decryptData(nguoiKK) || currentUser || '';
                const decGhiChu = decryptData(ghiChu) || '';
                const decKetQua = decryptData(ket_qua_kk || 'Khớp danh mục') || 'Khớp danh mục';
                const decPhuongAn = decryptData(phuong_an_xl || 'Giữ nguyên') || 'Giữ nguyên';
                const decTepDinhKem = decryptData(tep_dinh_kem || '') || '';

                // Tự động điền thời gian thực nếu cột thoi_gian / thoiGian bỏ trống
                const rawTimeInput = thoi_gian !== undefined ? thoi_gian : thoiGian;
                const decryptedTime = rawTimeInput ? decryptData(rawTimeInput).toString().trim() : '';
                const decThoiGian = decryptedTime || new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });

                const decTsName = decryptData(tsName) || '';

                const encTsId = encryptData(rawTargetTsId);
                const encPhongBan = encryptData(decPhongBan);
                const encSerial = encryptData(decSerial);
                const encNguoiKK = encryptData(decNguoiKK);
                const encGhiChu = encryptData(decGhiChu);
                const encDotId = encryptData(rawTargetDotId);
                const encKetQua = encryptData(decKetQua);
                const encPhuongAn = encryptData(decPhuongAn);
                const encTepDinhKem = encryptData(decTepDinhKem);
                const encThoiGian = encryptData(decThoiGian);
                const encTsName = encryptData(decTsName);

                try {
                    await connection.execute(
                        'INSERT INTO lich_su_kk (tsId, phong_ban, so_serial, nguoiKK, ghiChu, dotId, ket_qua_kk, phuong_an_xl, tep_dinh_kem, thoiGian, tsName) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                        [encTsId, encPhongBan, encSerial, encNguoiKK, encGhiChu, encDotId, encKetQua, encPhuongAn, encTepDinhKem, encThoiGian, encTsName]
                    );

                    existingPairs.add(pairKey);
                    successCount++;

                    await logAssetAction(connection, {
                        ts_id: rawTargetTsId,
                        action_type: 'AUDIT',
                        performed_by: decNguoiKK || currentUser || 'Cán bộ kiểm kê',
                        old_data: null,
                        new_data: {
                            dotId: rawTargetDotId,
                            tsId: rawTargetTsId,
                            tsName: decTsName,
                            phong_ban: decPhongBan,
                            so_serial: decSerial,
                            ket_qua_kk: decKetQua,
                            phuong_an_xl: decPhuongAn,
                            nguoiKK: decNguoiKK,
                            ghiChu: decGhiChu,
                            tep_dinh_kem: decTepDinhKem,
                            thoiGian: decThoiGian
                        },
                        note: 'Import Excel lịch sử kiểm kê cho đợt ID [' + rawTargetDotId + ']'
                    });
                } catch (insertErr) {
                    batchErrors.push('Lỗi thêm mới mã ' + rawTargetTsId + ': ' + insertErr.message);
                }
            }

            return res.json({
                success: true,
                successCount,
                duplicateCount,
                errors: batchErrors
            });
        }
        // 7. XÓA LỊCH SỬ KIỂM KÊ (LOG: DELETE)
        if (action === 'delete_history' && req.method === 'POST') {
            const { id, currentUser } = req.body;

            const [oldRows] = await connection.execute('SELECT * FROM lich_su_kk WHERE id = ?', [id]);
            const oldRowPlain = oldRows[0] ? decryptObjectFields(oldRows[0]) : null;
            const targetTsId = oldRowPlain ? (oldRowPlain.tsId || 'UNKNOWN') : 'UNKNOWN';

            await connection.execute('DELETE FROM lich_su_kk WHERE id = ?', [id]);

            await logAssetAction(connection, {
                ts_id: targetTsId,
                action_type: 'DELETE',
                performed_by: currentUser || 'Hệ thống',
                old_data: oldRowPlain,
                new_data: null,
                note: 'Xóa bản ghi lịch sử kiểm kê ID: ' + id
            });

            return res.json({ success: true, message: 'Đã xóa lịch sử!' });
        }

        // 7.1. CẬP NHẬT LỊCH SỬ KIỂM KÊ (LOG: UPDATE)
        if (action === 'update_history' && req.method === 'POST') {
            const { id, phong_ban, so_serial, nguoiKK, ket_qua_kk, phuong_an_xl, tep_dinh_kem, ghiChu, currentUser } = req.body;

            if (!id) {
                return res.status(400).json({ success: false, error: 'Thiếu ID lịch sử cần cập nhật!' });
            }

            const [oldRows] = await connection.execute('SELECT * FROM lich_su_kk WHERE id = ?', [id]);
            const oldRowPlain = oldRows[0] ? decryptObjectFields(oldRows[0]) : {};
            const targetTsId = oldRowPlain.tsId || 'UNKNOWN';

            const decPhongBan = decryptData(phong_ban) || '';
            const decSerial = decryptData(so_serial) || '';
            const decNguoiKK = decryptData(nguoiKK) || '';
            const decKetQua = decryptData(ket_qua_kk) || '';
            const decPhuongAn = decryptData(phuong_an_xl) || '';
            const decTepDinhKem = decryptData(tep_dinh_kem || '') || '';
            const decGhiChu = decryptData(ghiChu) || '';

            const encPhongBan = encryptData(decPhongBan);
            const encSerial = encryptData(decSerial);
            const encNguoiKK = encryptData(decNguoiKK);
            const encKetQua = encryptData(decKetQua);
            const encPhuongAn = encryptData(decPhuongAn);
            const encTepDinhKem = encryptData(decTepDinhKem);
            const encGhiChu = encryptData(decGhiChu);

            await connection.execute(
                'UPDATE lich_su_kk SET phong_ban = ?, so_serial = ?, nguoiKK = ?, ket_qua_kk = ?, phuong_an_xl = ?, tep_dinh_kem = ?, ghiChu = ? WHERE id = ?',
                [encPhongBan, encSerial, encNguoiKK, encKetQua, encPhuongAn, encTepDinhKem, encGhiChu, id]
            );

            await logAssetAction(connection, {
                ts_id: targetTsId,
                action_type: 'UPDATE',
                performed_by: currentUser || 'Hệ thống',
                old_data: oldRowPlain,
                new_data: {
                    ...oldRowPlain,
                    phong_ban: decPhongBan,
                    so_serial: decSerial,
                    nguoiKK: decNguoiKK,
                    ket_qua_kk: decKetQua,
                    phuong_an_xl: decPhuongAn,
                    tep_dinh_kem: decTepDinhKem,
                    ghiChu: decGhiChu
                },
                note: 'Cập nhật toàn bộ nội dung bản ghi kiểm kê ID: ' + id
            });

            return res.json({ success: true, message: 'Đã cập nhật lịch sử thành công!' });
        }
        // 7.2. XÓA LỊCH SỬ KIỂM KÊ THEO MÀN HÌNH / DANH SÁCH ĐANG HIỂN THỊ (LOG: DELETE)
        if (action === 'delete_history_batch' && req.method === 'POST') {
            const { ids, currentUser } = req.body;

            if (!ids || !Array.isArray(ids) || ids.length === 0) {
                return res.status(400).json({ success: false, error: 'Không có bản ghi nào trên màn hình để xóa!' });
            }

            const cleanIds = ids
                .map(id => Number(id))
                .filter(id => Number.isInteger(id) && id > 0);

            if (cleanIds.length === 0) {
                return res.status(400).json({ success: false, error: 'Danh sách ID không hợp lệ!' });
            }

            const placeholders = cleanIds.map(() => '?').join(',');
            const [targetRows] = await connection.execute(
                `SELECT * FROM lich_su_kk WHERE id IN (${placeholders})`,
                cleanIds
            );

            if (targetRows.length === 0) {
                return res.status(404).json({ success: false, error: 'Không tìm thấy dữ liệu kiểm kê phù hợp để xóa!' });
            }

            const [delResult] = await connection.execute(
                `DELETE FROM lich_su_kk WHERE id IN (${placeholders})`,
                cleanIds
            );

            for (const row of targetRows) {
                const oldRowPlain = decryptObjectFields(row);
                await logAssetAction(connection, {
                    ts_id: (oldRowPlain && oldRowPlain.tsId) || 'UNKNOWN',
                    action_type: 'DELETE',
                    performed_by: currentUser || 'Hệ thống',
                    old_data: oldRowPlain,
                    new_data: null,
                    note: `Xóa theo màn hình hiển thị - lịch sử kiểm kê ID: ${row.id}`
                });
            }

            return res.json({
                success: true,
                deletedCount: delResult.affectedRows,
                message: `Đã xóa ${delResult.affectedRows} bản ghi kiểm kê đang hiển thị!`
            });
        }
        // 8. UPLOAD MỌI LOẠI FILE QUA GOOGLE APPS SCRIPT WEB APP
        if (action === 'upload_drive' && req.method === 'POST') {
            const { fileName, fileData, mimeType } = req.body;
            const SCRIPT_WEB_APP_URL = process.env.GOOGLE_SCRIPT_WEB_APP_URL;

            if (!SCRIPT_WEB_APP_URL) {
                return res.status(500).json({ success: false, error: 'Chưa cấu hình GOOGLE_SCRIPT_WEB_APP_URL trong biến môi trường!' });
            }

            const response = await fetch(SCRIPT_WEB_APP_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'upload', fileName, fileData, mimeType })
            });

            const textRes = await response.text();
            try {
                return res.json(JSON.parse(textRes));
            } catch (err) {
                return res.status(500).json({ success: false, error: 'Lỗi phản hồi từ Google Drive (không phải JSON).' });
            }
        }

        // 9. XÓA DRIVE THỰC TẾ QUA GOOGLE APPS SCRIPT
        if (action === 'delete_drive' && req.method === 'POST') {
            const { fileUrl, fileId } = req.body;
            const SCRIPT_WEB_APP_URL = process.env.GOOGLE_SCRIPT_WEB_APP_URL;

            if (!SCRIPT_WEB_APP_URL) {
                return res.status(500).json({ success: false, error: 'Chưa cấu hình GOOGLE_SCRIPT_WEB_APP_URL!' });
            }

            if (!fileUrl && !fileId) {
                return res.status(400).json({ success: false, error: 'Thiếu fileUrl hoặc fileId để xóa!' });
            }

            const response = await fetch(SCRIPT_WEB_APP_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ 
                    action: 'delete_drive', 
                    fileUrl: fileUrl, 
                    fileId: fileId 
                })
            });

            const textRes = await response.text();
            try {
                return res.json(JSON.parse(textRes));
            } catch (err) {
                return res.status(500).json({ success: false, error: 'Lỗi phản hồi từ Google Drive (không phải JSON).' });
            }
        }

        // 10. LOẠI BỎ TỆP DANH MỤC TÀI SẢN KHỎI CSDL (LOG: DELETE ATTACHMENT)
        if (action === 'remove_asset_file' && req.method === 'POST') {
            const { ma_tai_san, removeUrl, currentUser } = req.body;

            if (!ma_tai_san || !removeUrl) {
                return res.status(400).json({ success: false, error: 'Thiếu mã tài sản hoặc URL tệp cần xóa!' });
            }

            const rawMaTS = decryptData(ma_tai_san).toString().trim();
            const [allAssets] = await connection.execute('SELECT * FROM danh_sach_tai_san');

            let matchedDbRow = null;
            for (let row of allAssets) {
                let decMa = decryptData(row.ma_tai_san).toString().trim();
                if (decMa === rawMaTS || row.ma_tai_san === rawMaTS) {
                    matchedDbRow = row;
                    break;
                }
            }

            if (!matchedDbRow) {
                return res.status(404).json({ success: false, error: 'Không tìm thấy tài sản trong CSDL!' });
            }

            const oldAssetPlain = decryptObjectFields(matchedDbRow);
            let decryptedHinhAnh = oldAssetPlain.hinh_anh || '';
            let urlList = decryptedHinhAnh.split(',').map(s => s.trim()).filter(Boolean);
            let updatedList = urlList.filter(url => url !== removeUrl.trim());

            let newHinhAnhEncrypted = encryptData(updatedList.join(','));

            await connection.execute(
                'UPDATE danh_sach_tai_san SET hinh_anh = ? WHERE ma_tai_san = ?', 
                [newHinhAnhEncrypted, matchedDbRow.ma_tai_san]
            );

            await logAssetAction(connection, {
                ts_id: rawMaTS,
                action_type: 'DELETE',
                performed_by: currentUser || 'Hệ thống',
                old_data: oldAssetPlain,
                new_data: { 
                    ...oldAssetPlain, 
                    hinh_anh: updatedList.join(',') 
                },
                note: 'Xóa tệp đính kèm [' + removeUrl.trim() + '] khỏi danh mục tài sản'
            });

            return res.json({ 
                success: true, 
                message: 'Đã cập nhật CSDL thành công!',
                remainingUrls: updatedList.join(',')
            });
        }

        // 11. XUẤT BÁO CÁO CSV
        if (action === 'export_excel') {
            try {
                const selectedDotId = req.query.dot_id ? String(req.query.dot_id).trim() : '';

                const [allRows] = await connection.execute('SELECT * FROM lich_su_kk ORDER BY id DESC');
                const [allDots] = await connection.execute('SELECT id, name FROM dot_kiem_ke');

                const dotMap = new Map();
                allDots.forEach(d => dotMap.set(String(d.id), d.name));

                let filteredRows = allRows;
                if (selectedDotId) {
                    filteredRows = allRows.filter(row => {
                        const decryptedDotId = (decryptData(row.dotId) || row.dotId || '').toString().trim();
                        return decryptedDotId === selectedDotId || String(row.dotId).trim() === selectedDotId;
                    });
                }

                let csvContent = "\uFEFF";
                csvContent += "STT,Đợt Kiểm Kê,Mã Tài Sản,Tên Tài Sản,Phòng Ban,Số Serial,Cán Bộ Kiểm Kê,Kết Quả KK,Phương Án Xử Lý,Thời Gian,Ghi Chú\n";

                filteredRows.forEach((row, index) => {
                    const decryptedDotId = (decryptData(row.dotId) || row.dotId || '').toString().trim();
                    const dotName = dotMap.get(decryptedDotId) || dotMap.get(String(row.dotId).trim()) || decryptedDotId;

                    const tsName = decryptData(row.tsName) || row.tsName || '';
                    const phong_ban = decryptData(row.phong_ban) || row.phong_ban || '';
                    const so_serial = decryptData(row.so_serial) || row.so_serial || '';
                    const ket_qua_kk = decryptData(row.ket_qua_kk) || row.ket_qua_kk || '';
                    const phuong_an_xl = decryptData(row.phuong_an_xl) || row.phuong_an_xl || '';
                    const ghiChu = decryptData(row.ghiChu) || row.ghiChu || '';

                    csvContent += '"' + (index + 1) + '","' + dotName + '","' + row.tsId + '","' + tsName + '","' + phong_ban + '","' + so_serial + '","' + (row.nguoiKK || '') + '","' + ket_qua_kk + '","' + phuong_an_xl + '","' + (row.thoiGian || '') + '","' + ghiChu + '"\n';
                });

                const fileName = 'Bao_Cao_Kiem_Ke_' + Date.now() + '.csv';
                res.setHeader('Content-Type', 'text/csv; charset=utf-8');
                res.setHeader('Content-Disposition', 'attachment; filename=' + fileName);
                return res.send(csvContent);

            } catch (error) {
                return res.status(500).json({ success: false, message: 'Lỗi xuất báo cáo: ' + error.message });
            }
        }

        // 12. LOẠI BỎ TỆP LỊCH SỬ KIỂM KÊ KHỎI CSDL (LOG: DELETE ATTACHMENT)
        if (action === 'remove_history_file' && req.method === 'POST') {
            const id = req.body.id || req.body.historyId;
            const removeUrl = req.body.removeUrl;
            const currentUser = req.body.currentUser;

            if (!id || id === 'null' || !removeUrl) {
                return res.status(400).json({ 
                    success: false, 
                    error: 'Thiếu ID lịch sử hoặc URL tệp cần xóa!' 
                });
            }

            const cleanId = Number(id);
            const cleanRemoveUrl = removeUrl.toString().trim();

            const [rows] = await connection.execute('SELECT * FROM lich_su_kk WHERE id = ?', [cleanId]);

            if (rows.length === 0) {
                return res.status(404).json({ success: false, error: 'Không tìm thấy dòng lịch sử trong CSDL!' });
            }

            const oldHistoryPlain = decryptObjectFields(rows[0]);
            const targetTsId = oldHistoryPlain.tsId || 'UNKNOWN';
            let decryptedTep = oldHistoryPlain.tep_dinh_kem || '';
            let urlList = decryptedTep.split(',').map(s => s.trim()).filter(Boolean);
            let updatedList = urlList.filter(url => url !== cleanRemoveUrl);

            let newTepEncrypted = encryptData(updatedList.join(','));

            await connection.execute(
                'UPDATE lich_su_kk SET tep_dinh_kem = ? WHERE id = ?', 
                [newTepEncrypted, cleanId]
            );

            await logAssetAction(connection, {
                ts_id: targetTsId,
                action_type: 'DELETE',
                performed_by: currentUser || 'Hệ thống',
                old_data: oldHistoryPlain,
                new_data: { 
                    ...oldHistoryPlain, 
                    tep_dinh_kem: updatedList.join(',') 
                },
                note: 'Xóa tệp đính kèm [' + cleanRemoveUrl + '] trong lịch sử kiểm kê ID: ' + cleanId
            });

            return res.json({ 
                success: true, 
                message: 'Đã cập nhật tệp đính kèm lịch sử trong CSDL thành công!',
                remainingUrls: updatedList.join(',')
            });
        }

        return res.status(404).json({ success: false, error: 'Action không hợp lệ' });

    } catch (error) {
        console.error('API Error:', error);
        return res.status(500).json({ success: false, error: error.message });
    } finally {
        if (connection) {
            try { await connection.end(); } catch (e) {}
        }
    }
};
