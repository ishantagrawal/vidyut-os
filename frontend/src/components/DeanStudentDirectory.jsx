import React, { useCallback, useEffect, useState } from 'react';
import { Download, RotateCcw, Search, Smartphone, Upload, Users } from 'lucide-react';
import { apiFetch } from '../api';
import { extractErrorMessage } from '../utils/errorParser.ts';
import { ListRowSkeleton } from './SkeletonLoader';

function formatCsvField(value) {
  return `"${String(value ?? '').replace(/"/g, '""')}"`;
}

export default function DeanStudentDirectory({ apiUrl, onStudentsChanged }) {
  const [students, setStudents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [resettingId, setResettingId] = useState('');
  const [query, setQuery] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [issuedCredentials, setIssuedCredentials] = useState([]);

  const loadStudents = useCallback(async (searchText = '') => {
    setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams({ limit: '100', offset: '0' });
      if (searchText.trim()) params.set('q', searchText.trim());
      const res = await apiFetch(`${apiUrl}/api/onboarding/students?${params.toString()}`);
      const data = await res.json().catch(() => []);
      if (!res.ok) throw new Error(extractErrorMessage(data, 'Could not load students.'));
      setStudents(Array.isArray(data) ? data : []);
    } catch (err) {
      setError(extractErrorMessage(err, 'Could not load students.'));
    } finally {
      setLoading(false);
    }
  }, [apiUrl]);

  useEffect(() => {
    void loadStudents('');
  }, [loadStudents]);

  const handleSearch = (event) => {
    event.preventDefault();
    void loadStudents(query);
  };

  const handleCsvUpload = async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const file = form.elements.studentsCsv?.files?.[0];
    if (!file) return;
    setUploading(true);
    setError('');
    setMessage('');
    setIssuedCredentials([]);
    try {
      const body = new FormData();
      body.append('file', file);
      const res = await apiFetch(`${apiUrl}/api/dean/students/csv`, { method: 'POST', body });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(extractErrorMessage(data, 'Could not import student CSV.'));
      const accounts = Array.isArray(data.accounts) ? data.accounts : [];
      const issued = accounts.filter((item) => item.temporary_password);
      setIssuedCredentials(issued);
      setMessage(
        `${accounts.length} student records processed (${issued.length} temporary passwords generated; 32-bit BLE Roll IDs assigned).`,
      );
      form.reset();
      await loadStudents(query);
      onStudentsChanged?.();
    } catch (err) {
      setError(extractErrorMessage(err, 'Could not import student CSV.'));
    } finally {
      setUploading(false);
    }
  };

  const handleResetDeviceBinding = async (student) => {
    if (resettingId) return;
    if (!window.confirm(
      `Reset hardware device binding for ${student.full_name} (${student.user_id})? They will re-bind on next attendance check-in.`,
    )) {
      return;
    }
    setResettingId(student.user_id);
    setError('');
    setMessage('');
    try {
      const res = await apiFetch(
        `${apiUrl}/api/attendance-v2/device/reset/${encodeURIComponent(student.user_id)}`,
        { method: 'POST' },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(extractErrorMessage(data, 'Could not reset device binding.'));
      setStudents((current) => current.map((item) => (
        item.user_id === student.user_id
          ? { ...item, has_device_bound: false, biometric_status: 'Unenrolled' }
          : item
      )));
      setMessage(data.message || `Device binding reset for ${student.full_name} (${student.user_id}).`);
    } catch (err) {
      setError(extractErrorMessage(err, 'Could not reset device binding.'));
    } finally {
      setResettingId('');
    }
  };

  const downloadCredentialsCsv = () => {
    if (!issuedCredentials.length) return;
    const header = ['user_id', 'full_name', 'roll_id', 'temporary_password'];
    const lines = [
      header.join(','),
      ...issuedCredentials.map((item) => [
        formatCsvField(item.user_id),
        formatCsvField(item.full_name),
        formatCsvField(item.roll_id || item.ble_roll_id || ''),
        formatCsvField(item.temporary_password),
      ].join(',')),
    ];
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'vidyut-student-temporary-passwords.csv';
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="pb-24">
      {message && <div className="ptm-alert-success" role="status">{message}</div>}
      {error && <div className="ptm-alert-error" role="alert">{error}</div>}

      <div className="ptm-card">
        <div className="ptm-section-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Upload size={18} color="#002970" />
          Bulk Student CSV Onboarding (up to 1,000 rows)
        </div>
        <p className="ptm-list-sub" style={{ marginBottom: 12 }}>
          Required columns: <code>roll_no</code>, <code>name</code>, <code>department</code> (optional: <code>year</code>, <code>division</code>, <code>hostel_block</code>, <code>wing</code>, <code>room</code>, <code>phone</code>). Deterministic 32-bit BLE Roll IDs are assigned automatically.
        </p>
        <form onSubmit={handleCsvUpload} className="ptm-form-stack">
          <input
            type="file"
            name="studentsCsv"
            accept=".csv,text/csv"
            className="ptm-input"
            required
          />
          <button type="submit" className="ptm-btn-primary" disabled={uploading}>
            {uploading ? 'Importing students…' : 'Upload & Process Student CSV'}
          </button>
        </form>

        {issuedCredentials.length > 0 && (
          <div style={{ marginTop: 14 }}>
            <div className="ptm-row-between" style={{ marginBottom: 8 }}>
              <strong style={{ fontSize: 13 }}>Issued One-Time Passwords ({issuedCredentials.length})</strong>
              <button type="button" className="ptm-btn-secondary" onClick={downloadCredentialsCsv} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Download size={14} /> Download Credentials CSV
              </button>
            </div>
            <div className="ptm-list-sub">
              Save or export these passwords now — they cannot be viewed again after leaving this screen.
            </div>
          </div>
        )}
      </div>

      <div className="ptm-card">
        <div className="ptm-section-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Users size={18} color="#002970" />
          Student Directory & Device Reset ({students.length})
        </div>
        <form onSubmit={handleSearch} className="ptm-search-pill">
          <Search size={16} color="#64748B" />
          <input
            type="text"
            placeholder="Search by Roll No, Name, Department, or Hostel…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <button type="submit" className="ptm-btn-secondary" style={{ width: 'auto' }}>Search</button>
        </form>

        {loading ? (
          <ListRowSkeleton count={4} />
        ) : students.length === 0 ? (
          <div className="ptm-list-sub" style={{ textAlign: 'center', padding: 18 }}>
            No matching students found.
          </div>
        ) : (
          <div className="ptm-list">
            {students.map((student) => (
              <div key={student.user_id} className="ptm-list-row">
                <div className="ptm-avatar-pastel" style={{ background: '#E0F2FE', color: '#002970' }}>
                  {(student.full_name || 'ST').slice(0, 2).toUpperCase()}
                </div>
                <div className="ptm-list-main">
                  <div className="ptm-list-title">{student.full_name} ({student.user_id})</div>
                  <div className="ptm-list-sub">
                    {student.department || 'Department unset'} • {student.year || 'Year unset'} • {student.hostel_block || 'Day Scholar'}
                  </div>
                  <div className="ptm-list-sub" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
                    <span className="ptm-tag-pill">BLE Roll ID: {student.roll_id || student.ble_roll_id || '—'}</span>
                    <span className="ptm-tag-pill" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      <Smartphone size={12} />
                      {student.has_device_bound || student.biometric_status === 'Locked' ? 'Device bound' : 'Not bound'}
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  className="ptm-btn-secondary"
                  disabled={resettingId === student.user_id}
                  onClick={() => handleResetDeviceBinding(student)}
                  style={{ width: 'auto', display: 'inline-flex', alignItems: 'center', gap: 6 }}
                >
                  <RotateCcw size={13} />
                  {resettingId === student.user_id ? 'Resetting…' : 'Reset Device Binding'}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
