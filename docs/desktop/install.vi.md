# Cài Ludy Desktop (Windows & macOS)

Ludy Desktop là ứng dụng nhỏ nằm trên khay hệ thống (Windows) hoặc thanh menu (macOS): đăng nhập một lần qua trình duyệt rồi chạy gọn ở nền. Hướng dẫn tiếng Anh: [install.md](install.md).

> **Hai loại bản cài:**
> - **Bản phát hành chính thức (đã ký số):** tải từ trang phát hành (GitHub Releases có thẻ `desktop-v*` hoặc trang tải của đơn vị vận hành). Bản Windows có chữ ký Authenticode ([signing-runbook.md](signing-runbook.md)); bản macOS được ký Apple Developer ID và chứng thực (notarized) bởi Apple ([mac-signing-runbook.md](mac-signing-runbook.md)) để SmartScreen và Gatekeeper không chặn cảnh báo nhà phát hành lạ.
> - **Bản thử nghiệm CI chưa ký số:** tải từ artifact của workflow `desktop-build` (`ludy-desktop-unsigned-win32-x64` hoặc `ludy-desktop-unsigned-darwin`) để kiểm thử nội bộ. Windows SmartScreen và macOS Gatekeeper sẽ cảnh báo hoặc chặn khi chạy bản chưa ký.

## 1. Tải bản cài và kiểm tra tệp

### Trên Windows (x64)

1. Tải `LudyDesktop-Setup.exe` (và tùy chọn `SHA256SUMS.txt`) từ bản phát hành chính thức.
2. Khuyến nghị kiểm tra mã SHA-256 trong PowerShell trước khi chạy:

```powershell
Get-FileHash .\LudyDesktop-Setup.exe -Algorithm SHA256
```

Đối chiếu kết quả với dòng `LudyDesktop-Setup.exe` trong `SHA256SUMS.txt`.
3. Kiểm tra chữ ký số của trình cài đặt: bấm chuột phải vào `LudyDesktop-Setup.exe`, chọn **Properties -> Digital Signatures** (hoặc chạy `Get-AuthenticodeSignature .\LudyDesktop-Setup.exe` trong PowerShell và kiểm tra `Status` là `Valid`).

### Trên macOS (Apple Silicon `arm64` và Intel `x64`)

1. Chọn đúng tệp `.dmg` theo máy Mac của bạn:
   - Máy Mac chip Apple Silicon (M1, M2, M3, M4 trở lên): `LudyDesktop-<version>-darwin-arm64.dmg`
   - Máy Mac chip Intel: `LudyDesktop-<version>-darwin-x64.dmg`
2. Kiểm tra mã SHA-256 và xác thực Apple Gatekeeper trong Terminal trước khi mở:

```bash
shasum -a 256 LudyDesktop-<version>-darwin-arm64.dmg
spctl -a -t open --context context:primary-signature -vv LudyDesktop-<version>-darwin-arm64.dmg
```

Đối chiếu mã SHA-256 với `SHA256SUMS-darwin-<arch>.txt` và bảo đảm `spctl` trả về `accepted` với `source=Notarized Developer ID`.

### Với bản thử nghiệm CI chưa ký số

1. Mở workflow **desktop-build** trong GitHub Actions và chọn lần chạy xanh trên commit cần thử.
2. Tải `ludy-desktop-unsigned-win32-x64` hoặc `ludy-desktop-unsigned-darwin` (lưu 7 ngày) và giải nén. Chỉ cài trên máy bạn tin cậy.

## 2. Cài đặt và kiểm tra bảo mật

### Trên Windows

1. Bấm đúp `LudyDesktop-Setup.exe`.
2. **Với bản đã ký số:** Windows không hiện chặn nhà phát hành lạ ("Unknown publisher"); nếu SmartScreen hiện hộp xác nhận theo uy tín chứng chỉ mới, hãy kiểm tra đúng tên nhà phát hành rồi tiếp tục cài đặt. (Với bản thử nghiệm CI chưa ký số, chọn **More info -> Run anyway**.)
3. Ứng dụng cài riêng cho tài khoản Windows của bạn (không cần quyền quản trị) vào `%LOCALAPPDATA%\LudyDesktop` rồi tự khởi chạy. Tìm biểu tượng chấm tròn của Ludy Desktop ở vùng thông báo (`Win+B`, phím mũi tên, rồi `Enter`).

### Trên macOS

1. Mở tệp `.dmg` và kéo **Ludy Desktop.app** vào thư mục **Applications**.
2. Mở **Ludy Desktop** từ `/Applications`. Với bản đã ký số và được Apple chứng thực (notarized), macOS mở ứng dụng bình thường mà không hiện cảnh báo "unidentified developer" hay Gatekeeper chặn mở.
3. Có thể kiểm tra lại chữ ký ứng dụng sau khi cài bằng Terminal:

```bash
codesign --verify --deep --strict --verbose=2 "/Applications/Ludy Desktop.app"
spctl -a -t exec -vv "/Applications/Ludy Desktop.app"
```

4. Biểu tượng chấm tròn của Ludy Desktop sẽ xuất hiện trên thanh menu (góc trên bên phải màn hình macOS).

## 3. Trỏ ứng dụng về Ludy của bạn

Bản cài đặt chính thức của Ludy Desktop mặc định kết nối tới Ludy Cloud (`https://app.ludy.vn`), nên bạn có thể đăng nhập ngay sau khi cài mà không cần cấu hình thêm. Nếu muốn trỏ về máy chủ tự vận hành (self-hosted) hoặc máy thử nghiệm cục bộ, hãy cấu hình bằng biến môi trường hoặc tệp `config.json` (thứ tự ưu tiên: biến `LUDY_URL` -> tệp `config.json` -> địa chỉ mặc định khi đóng gói):

- Biến môi trường của người dùng: `LUDY_URL=https://ludy.cong-ty-ban.example` (bắt buộc `https`; chỉ dùng `http://localhost:8080` khi thử trên máy)
- Tệp `config.json`:
  - **Windows:** `%APPDATA%\ludy-desktop\config.json`
  - **macOS:** `~/Library/Application Support/ludy-desktop/config.json`

```json
{
  "ludyUrl": "https://ludy.cong-ty-ban.example",
  "updateUrl": "https://updates.cong-ty-ban.example/ludy-desktop/darwin-arm64"
}
```

(Dùng `.../win32-x64` trên Windows, `.../darwin-arm64` trên Mac Apple Silicon, hoặc `.../darwin-x64` trên Mac Intel.)

Cấu hình tự cập nhật (tùy chọn):

- `LUDY_DESKTOP_UPDATE_URL` (hoặc `"updateUrl"` trong `config.json`): thư mục `https` chứa nguồn cập nhật do đơn vị vận hành cung cấp (hoặc đường dẫn tương đối bắt đầu bằng `/` trên cùng tên miền `LUDY_URL`). Nếu không đặt, tự cập nhật sẽ tắt và menu ghi rõ.
- `LUDY_DESKTOP_UPDATE_ORIGIN` (hoặc `"updateOrigin"`): ghim đúng tên miền gốc của nguồn cập nhật.
- **Windows:** `LUDY_DESKTOP_UPDATE_PUBLISHER_SHA1` (hoặc `"updatePublisherThumbprint"`): mã SHA-1 gồm 40 ký tự hex của chứng chỉ ký phát hành.
- **macOS:** `LUDY_DESKTOP_UPDATE_TEAM_ID` (hoặc `"updateTeamId"`): mã Apple Developer Team ID gồm 10 ký tự chữ và số.
- Khởi động lại Ludy Desktop sau khi thay đổi cấu hình.

## 4. Đăng nhập, quyền ghi âm (macOS) và đăng xuất

- Chọn **Đăng nhập** trên menu để mở trình duyệt tới máy chủ Ludy của bạn. Đăng nhập như bình thường, chọn tổ chức và bấm **Cho phép**. Trình duyệt chuyển về ứng dụng và biểu tượng chuyển màu xanh lá.
- Chọn **Đăng xuất** để xóa phiên đăng nhập trên máy tính này.
- **Quyền ghi âm cuộc họp trên macOS (khi máy chủ bật tính năng):** trên macOS 14.2 trở lên, nếu dùng tính năng ghi cuộc họp, hãy cấp quyền **Microphone** và **System Audio Recording Only** (hoặc Screen & System Audio Recording) trong **System Settings -> Privacy & Security** khi được hỏi. Ứng dụng chỉ ghi sau khi bạn xác nhận thông báo đồng ý và bấm bắt đầu.

Màu sắc biểu tượng:

- Xám: chưa đăng nhập
- Xanh lá: đã đăng nhập
- Đỏ (có chấm trắng khi ghi): đang ghi âm cuộc họp (nếu máy chủ bật tính năng)
- Xanh dương: đã tải xong bản cập nhật, sẵn sàng khởi động lại
- Đỏ trơn: có lỗi (cấu hình sai, đăng nhập bị từ chối, không đăng ký được phím tắt Lưu nhanh, hoặc kiểm tra cập nhật lỗi)

## 5. Cài đặt, Thông báo trên máy tính và Lưu nhanh

Mở **Cài đặt...** từ menu khay hệ thống (Windows) hoặc thanh menu (macOS) sau khi đăng nhập. Thiết lập được lưu riêng cho từng tài khoản và tổ chức trong tệp `prefs.json` cùng thư mục dữ liệu người dùng; cả Thông báo trên máy tính và phím tắt Lưu nhanh đều mặc định **tắt** cho tới khi bạn bật.

- **Thông báo trên máy tính:** khi bật, ứng dụng kiểm tra mỗi 45 giây khi chạy ở khay hệ thống và hiện thông báo hệ điều hành khi có tin nhắn khách hàng, đề xuất chờ duyệt hoặc biên bản cuộc họp mới. Nội dung thông báo không hiển thị tên khách hàng hay dữ liệu nhạy cảm; bấm vào thông báo để mở thẳng trang tương ứng trên trình duyệt, hoặc bấm **Mở cài đặt thông báo trên web** để chỉnh chi tiết trên Ludy web.
- **Lưu nhanh (Quick Add):** mở từ menu **Lưu nhanh...** trên khay hệ thống hoặc bằng phím tắt toàn cục (mặc định `Ctrl+Shift+L` trên Windows, `Cmd+Shift+L` trên macOS; có thể đổi sang tổ hợp phím khác trong **Cài đặt...**). Cửa sổ cho phép tạo **Ghi chú riêng tư** hoặc **Việc cần làm** và chỉ gửi lên máy chủ khi bạn bấm **Lưu vào Ludy** (không lưu bản nháp ngoại tuyến trên máy).
- **Cấp lại quyền cho phiên cũ:** nếu bạn đăng nhập từ phiên bản cũ chưa có quyền `notifications` hoặc `notes`, ứng dụng sẽ hiện nhắc **Kết nối lại để cấp quyền** trong Cài đặt hoặc trên khay hệ thống để bạn xác nhận một lần qua trình duyệt.

## Mã đăng nhập được lưu ở đâu

Mã đăng nhập chỉ được lưu dưới dạng dữ liệu đã mã hóa bởi hệ điều hành (`safeStorage`: Windows DPAPI hoặc macOS Keychain) trong tệp `session.bin` (`%APPDATA%\ludy-desktop\session.bin` trên Windows, `~/Library/Application Support/ludy-desktop/session.bin` trên macOS). Mã không bao giờ lưu dạng văn bản thường và không bao giờ ghi vào nhật ký. Nếu hệ điều hành không mã hóa được thì phiên chỉ giữ trong bộ nhớ tới khi thoát ứng dụng.

## Bản ghi được giữ ở đâu khi đang ghi

Trong lúc ghi cuộc họp, âm thanh được giữ thành từng đoạn trong thư mục `recordings/<id>/` ở cùng thư mục dữ liệu người dùng. Mỗi đoạn, và bản ghi nhỏ cho biết đoạn thuộc cuộc họp nào, được mã hóa (AES-256-GCM) bằng một khóa ngẫu nhiên tạo riêng cho bản ghi đó, và khóa chỉ được lưu sau khi được kho khóa của hệ điều hành (`safeStorage`) bọc lại, giống mã đăng nhập, nên không đoạn nào đọc được nếu không có tài khoản hệ điều hành của bạn. Nếu kho khóa của hệ điều hành không dùng được thì không ghi gì xuống đĩa: âm thanh chỉ nằm trong bộ nhớ (tối đa khoảng sáu giờ) và mất nếu ứng dụng thoát trước khi tải lên.

Khi tải lên lỗi (hoặc ứng dụng bị ngắt giữa chừng do sự cố), bản ghi chỉ nằm trên máy bạn cho đến khi được gửi đi hoặc bị xóa: khi ứng dụng khởi động và mỗi lần bạn đăng nhập, ứng dụng gửi lại những gì bạn đã ghi (thử ba lần, chỉ khi bạn đang đăng nhập đúng địa chỉ Ludy, tổ chức và người dùng đã ghi), và xóa bản ghi đã quá bảy ngày, bản ghi mà máy chủ không còn cuộc họp tương ứng hoặc từ chối, hoặc bản ghi không đọc được nữa. Khay hệ thống hiện "N bản ghi chưa tải lên" cùng **Tải lại bản ghi chưa tải lên** và **Xóa bản ghi chưa tải lên...** khi còn bản ghi chờ; không có gì được gửi sang tổ chức hay tài khoản khác. Các tệp âm thanh thường do phiên bản cũ của ứng dụng để lại (không có khóa, không ghi cuộc họp nào) bị xóa ở lần khởi động đầu tiên của phiên bản mới. Nếu kho khóa của hệ điều hành không dùng được và việc tải lên lỗi, bản ghi trong bộ nhớ được xóa sạch và giải phóng ngay (sau đó không còn gì để gửi lại).

### Kiểm soát kênh kiểm thử smoke trong bản phát hành

Bản phát hành vẫn giữ mô-đun điều khiển kiểm thử cục bộ (`apps/desktop/src/smoke.ts`) thay vì tách bản dựng riêng, để bộ kiểm thử Windows (kể cả `--expect-signed`) chạy trực tiếp trên đúng tệp nhị phân đã ký gửi tới người dùng. Khi dùng thực tế, kênh này luôn tắt theo hai lớp chặn: chỉ bật khi **đồng thời** đặt `LUDY_DESKTOP_SMOKE_DIR` là thư mục tuyệt đối cục bộ (không phải đường dẫn mạng UNC) **và** `LUDY_URL` dùng đúng tên máy loopback (`localhost`, `127.0.0.1` hoặc `[::1]`). Ngay cả khi bật, `state.json` không bao giờ ghi mã đăng nhập hay bí mật.

## Ngắt kết nối thiết bị

Trong Ludy web, mở **Cài đặt -> Thiết bị đã kết nối**: máy tính để bàn hiện cạnh các tiện ích trình duyệt kèm thời gian dùng gần nhất. Bấm **Ngắt kết nối** để thu hồi; ứng dụng tự đăng xuất ở lần kiểm tra kế tiếp (tối đa 15 phút hoặc ngay khi mở lại). Chủ sở hữu và quản trị viên có thể thu hồi thiết bị của thành viên khác.

## Tự cập nhật an toàn (từ phiên bản A lên B)

Khi đã cấu hình `LUDY_DESKTOP_UPDATE_URL`:

1. Ứng dụng kiểm tra bản mới lúc khởi động và định kỳ mỗi 6 giờ.
2. Trước khi cài đặt, ứng dụng bắt buộc xác thực nguồn cập nhật phải là `https` công cộng hợp lệ (không chấp nhận địa chỉ mạng nội bộ/SSRF, không chuyển hướng, không tải qua `http` ngoài loopback thử nghiệm), đối chiếu `release-manifest.json` (`signed: true`) và xác thực chữ ký nền tảng (Authenticode + RFC 3161 trên Windows; SHA-256 + kiểm tra cấu trúc ZIP/symlink + `codesign --verify --deep --strict` + Hardened Runtime + Apple Team ID + Gatekeeper `spctl` trên macOS). Nếu nguồn lỗi, chưa ký hoặc sai thông tin, ứng dụng từ chối cập nhật và giữ nguyên phiên bản đang chạy.
3. Khi hợp lệ, bản mới được tải ngầm và menu hiện **Khởi động lại để cập nhật**; ứng dụng không tự tắt giữa chừng khi chưa được bạn chọn.

## Gỡ cài đặt

- **Windows:** Mở **Settings -> Apps -> Ludy Desktop -> Uninstall** (`Update.exe --uninstall` xóa lối tắt, mục trong Apps & features và hẹn xóa `%LOCALAPPDATA%\LudyDesktop`). Tương tự macOS, quá trình gỡ cài đặt vẫn **giữ lại** `%APPDATA%\ludy-desktop` (`config.json`, `session.bin` đã mã hóa DPAPI và `Local State`) để lần cài lại giữ nguyên cấu hình máy chủ và phiên đã mã hóa. Bạn có thể tự xóa `%APPDATA%\ludy-desktop` nếu muốn dọn sạch dữ liệu cục bộ (ví dụ trước khi bàn giao máy).
- **macOS:** Thoát Ludy Desktop từ thanh menu, kéo **Ludy Desktop.app** từ `/Applications` vào **Trash** (Thùng rác), và có thể xóa thêm `~/Library/Application Support/ludy-desktop` nếu muốn dọn cấu hình.
- **Luôn vào Cài đặt -> Thiết bị đã kết nối trên Ludy web để thu hồi thiết bị dù giữ hay xóa tệp cục bộ**, vì việc gỡ cài đặt không báo cho máy chủ.
