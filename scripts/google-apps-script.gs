/**
 * Madhavbaug Landing Page -> Google Sheets Lead Capture Script
 *
 * Features:
 * - Saves leads into a "Leads" sheet with auto-created headers.
 * - Prevents duplicate submissions from the same 10-digit contact number within 24 hours.
 * - Uses LockService to prevent race conditions on simultaneous submissions.
 */

var SHEET_NAME = 'Leads';
var DUPLICATE_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 hours

function normalizePhone_(phone) {
  var digits = String(phone || '').replace(/\D/g, '');
  if (digits.length > 10) {
    digits = digits.slice(-10);
  }
  return digits;
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function getOrCreateSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAME);
  }
  if (sheet.getLastRow() === 0) {
    sheet.appendRow([
      'Timestamp',
      'Name',
      'Phone',
      'City',
      'Pincode',
      'Concern Code',
      'Consultation Mode',
      'Partner Lead ID',
      'UTM Source',
      'UTM Campaign',
      'Page URL'
    ]);
    sheet.getRange(1, 1, 1, 11).setFontWeight('bold');
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function doGet() {
  return jsonResponse_({ status: 'ok', message: 'Madhavbaug Lead Endpoint Active' });
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);

    var raw = e && e.postData && e.postData.contents ? e.postData.contents : '{}';
    var data = JSON.parse(raw);

    var name = String(data.name || '').trim();
    var phone = normalizePhone_(data.phone);
    var city = String(data.city || '').trim();
    var pincode = String(data.pincode || '').trim();
    var concernCode = String(data.concernCode || '').trim();
    var mode = String(data.mode || '').trim();
    var partnerLeadId = String(data.partnerLeadId || '').trim();
    var source = String(data.source || '').trim();
    var campaign = String(data.campaign || '').trim();
    var page = String(data.page || '').trim();

    if (!name || !/^[6-9]\d{9}$/.test(phone) || !city) {
      return jsonResponse_({
        status: 'error',
        message: 'Please enter valid name, 10-digit mobile number, and city.'
      });
    }

    var sheet = getOrCreateSheet_();
    var lastRow = sheet.getLastRow();
    var nowMs = Date.now();

    if (lastRow > 1) {
      var rows = sheet.getRange(2, 1, lastRow - 1, 3).getValues();
      for (var i = rows.length - 1; i >= 0; i--) {
        var rowTime = rows[i][0] ? new Date(rows[i][0]).getTime() : 0;
        var rowPhone = normalizePhone_(rows[i][2]);
        if (rowPhone === phone && rowTime && (nowMs - rowTime) < DUPLICATE_WINDOW_MS) {
          return jsonResponse_({
            status: 'duplicate',
            message: 'You already submitted. Please wait for 24 hours.'
          });
        }
      }
    }

    sheet.appendRow([
      new Date(nowMs),
      name,
      "'" + phone,
      city,
      pincode ? "'" + pincode : '',
      concernCode,
      mode,
      partnerLeadId,
      source,
      campaign,
      page
    ]);

    return jsonResponse_({
      status: 'success',
      message: 'Consultation request saved.'
    });
  } catch (err) {
    return jsonResponse_({
      status: 'error',
      message: err && err.message ? err.message : 'Server error'
    });
  } finally {
    try {
      lock.releaseLock();
    } catch (_) {}
  }
}
