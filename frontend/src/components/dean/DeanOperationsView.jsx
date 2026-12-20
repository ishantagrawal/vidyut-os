import React from 'react';
import { Shield } from 'lucide-react';

export default function DeanOperationsView({
  showCampusLife,
  showGateSecurity,
  page,
  setPage,
  hostels,
  deptForm,
  setDeptForm,
  handleCreateCentralDept,
  centralDepts,
  institutionEmailDomain,
  hostelForm,
  setHostelForm,
  handleSaveHostel,
  wardenForm,
  setWardenForm,
  handleUpdateWarden,
  gateSecurityForm,
  setGateSecurityForm,
  handleSaveGateSecurity,
  gateSecurityStaff,
}) {
  return (
    <>
      {/* ==========================================
          8. CENTRAL MAINTENANCE DEPARTMENTS
          ========================================== */}
      {showCampusLife && page === 'central_depts' && (
        <div>
          <div className="ptm-drill-header">
            <button className="ptm-back-btn" onClick={() => setPage('home')}>←</button>
            <h1 className="ptm-page-title">Central Institute Maintenance Wings</h1>
            <p className="ptm-page-sub tabular-nums">Central wings serve all configured hostels ({hostels.length}).</p>
          </div>

          <div className="ptm-card">
            <form onSubmit={handleCreateCentralDept} className="ptm-form-stack">
              <div>
                <label className="ptm-label">Department Code / Staff Login ID</label>
                <input
                  type="text"
                  className="ptm-input"
                  placeholder="e.g. ELECTRICITY, PLUMBING, LAN_WIFI"
                  value={deptForm.dept_id}
                  onChange={(e) => setDeptForm({ ...deptForm, dept_id: e.target.value.toUpperCase() })}
                  required
                />
              </div>
              <div>
                <label className="ptm-label">Department Title</label>
                <input
                  type="text"
                  className="ptm-input"
                  placeholder="e.g. Electrical Maintenance (Central)"
                  value={deptForm.name}
                  onChange={(e) => setDeptForm({ ...deptForm, name: e.target.value })}
                  required
                />
              </div>
              <div>
                <label className="ptm-label">Engineer / Supervisor Email</label>
                <input
                  type="email"
                  className="ptm-input"
                  placeholder={`maintenance@${institutionEmailDomain || 'college.edu'}`}
                  value={deptForm.email}
                  onChange={(e) => setDeptForm({ ...deptForm, email: e.target.value })}
                />
              </div>
              <button type="submit" className="ptm-btn-primary">+ Add Central Maintenance Wing</button>
            </form>
          </div>

          <div className="ptm-card">
            <div className="ptm-section-title tabular-nums">Active Central Departments ({centralDepts.length})</div>
            <div className="ptm-list">
              {centralDepts.map((d) => (
                <div key={d.id} className="ptm-list-row">
                  <div className="ptm-avatar-pastel">{d.icon || '⚡'}</div>
                  <div className="ptm-list-main">
                    <div className="ptm-list-title">{d.title}</div>
                    <div className="ptm-list-sub tabular-nums">ID: {d.id} • Scope: All configured hostels ({hostels.length})</div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* ==========================================
          9. HOSTEL WARDENS MANAGEMENT (9 BHAWANS)
          ========================================== */}
      {page === 'wardens' && (
        <div>
          <div className="ptm-drill-header">
            <button className="ptm-back-btn" onClick={() => setPage('home')}>←</button>
            <h1 className="ptm-page-title">Hostels, Wings & Wardens</h1>
          </div>

          <div className="ptm-card">
            <div className="ptm-section-title">Add a Hostel or Configure Its Wings</div>
            <form onSubmit={handleSaveHostel} className="ptm-form-stack">
              <label className="ptm-label">Hostel name
                <input className="ptm-input" value={hostelForm.name} onChange={(event) => setHostelForm({ ...hostelForm, name: event.target.value })} maxLength={100} required />
              </label>
              <label className="ptm-label">Wings (comma-separated)
                <input className="ptm-input" value={hostelForm.wings} onChange={(event) => setHostelForm({ ...hostelForm, wings: event.target.value })} placeholder="North, South, East" required />
              </label>
              <button type="submit" className="ptm-btn-primary">Save Hostel Configuration</button>
            </form>
            <div className="ptm-list mt-3.5">
              {hostels.map((hostel) => (
                <div className="ptm-list-row" key={hostel.hostel_id}>
                  <div className="ptm-avatar-pastel">🏢</div>
                  <div className="ptm-list-main">
                    <div className="ptm-list-title">{hostel.name}</div>
                    <div className="ptm-list-sub">Wings: {(hostel.wings || []).join(', ')}</div>
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="ptm-card">
            <div className="ptm-section-title">Assign a Warden to a Configured Hostel</div>
            <form onSubmit={handleUpdateWarden} className="ptm-form-stack">
              <div>
                <label className="ptm-label">Select hostel</label>
                <select
                  className="ptm-input"
                  value={wardenForm.hostel_id}
                  required
                  onChange={(e) => {
                    const found = hostels.find((h) => h.hostel_id === e.target.value);
                    if (found) {
                      setWardenForm({
                        user_id: found.warden_id || `CW_${found.hostel_id}`,
                        hostel_id: found.hostel_id,
                        hostel_block: found.name,
                        phone: found.warden_phone || '',
                        email: found.warden_email || ''
                      });
                    }
                  }}
                >
                  <option value="">Choose a hostel</option>
                  {hostels.map((hostel) => (
                    <option key={hostel.hostel_id} value={hostel.hostel_id}>
                      {hostel.name}
                    </option>
                  ))}
                </select>
              </div>
              <label className="ptm-label">Warden account ID
                <input className="ptm-input" value={wardenForm.user_id} onChange={(e) => setWardenForm({ ...wardenForm, user_id: e.target.value.toUpperCase() })} required />
              </label>
              <div>
                <label className="ptm-label">Work email (optional)</label>
                <input
                  type="email"
                  className="ptm-input"
                  value={wardenForm.email}
                  onChange={(e) => setWardenForm({ ...wardenForm, email: e.target.value })}
                />
              </div>
              <div>
                <label className="ptm-label">Hostel Office Phone</label>
                <input
                  type="text"
                  className="ptm-input"
                  value={wardenForm.phone}
                  onChange={(e) => setWardenForm({ ...wardenForm, phone: e.target.value })}
                />
              </div>
              <button type="submit" className="ptm-btn-primary">Save Warden Assignment</button>
            </form>
          </div>

          <div className="ptm-card">
            <div className="ptm-section-title">Configured Hostels</div>
            <div className="ptm-list">
              {hostels.map((h) => (
                <div key={h.hostel_id} className="ptm-list-row">
                  <div className="ptm-avatar-pastel">🏢</div>
                  <div className="ptm-list-main">
                    <div className="ptm-list-title">{h.name}</div>
                    <div className="ptm-list-sub tabular-nums">
                      {(h.wings || []).length} wings
                      {h.warden_id && <> • Warden account: <strong>{h.warden_id}</strong></>}
                      {h.warden_email && <> • ✉️ {h.warden_email}</>}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {showGateSecurity && page === 'gate_security' && (
        <div>
          <div className="ptm-drill-header">
            <button className="ptm-back-btn" onClick={() => setPage('home')}>←</button>
            <h1 className="ptm-page-title">Gate Security Accounts</h1>
          </div>
          <div className="ptm-card">
            <div className="ptm-section-title">Add authorized gate staff</div>
            <p className="ptm-list-sub">Only listed security accounts can verify gate outpasses; set passwords in Staff accounts.</p>
            <form onSubmit={handleSaveGateSecurity} className="ptm-form-stack">
              <div className="ptm-grid-2">
                <label className="ptm-label">Staff account ID
                  <input className="ptm-input" value={gateSecurityForm.user_id} onChange={(event) => setGateSecurityForm({ ...gateSecurityForm, user_id: event.target.value.toUpperCase() })} maxLength={40} required />
                </label>
                <label className="ptm-label">Full name
                  <input className="ptm-input" value={gateSecurityForm.full_name} onChange={(event) => setGateSecurityForm({ ...gateSecurityForm, full_name: event.target.value })} maxLength={160} required />
                </label>
              </div>
              <div className="ptm-grid-2">
                <label className="ptm-label">Work email (optional)
                  <input type="email" className="ptm-input" value={gateSecurityForm.email} onChange={(event) => setGateSecurityForm({ ...gateSecurityForm, email: event.target.value.trim().toLowerCase() })} />
                </label>
                <label className="ptm-label">Phone (optional)
                  <input type="tel" className="ptm-input" value={gateSecurityForm.phone} onChange={(event) => setGateSecurityForm({ ...gateSecurityForm, phone: event.target.value })} />
                </label>
              </div>
              <button type="submit" className="ptm-btn-primary">Save Gate Security Account</button>
            </form>
          </div>
          <div className="ptm-card">
            <div className="ptm-section-title tabular-nums">Authorized staff ({gateSecurityStaff.length})</div>
            {gateSecurityStaff.length === 0 ? (
              <div className="ptm-list-sub">No gate security accounts configured.</div>
            ) : (
              <div className="ptm-list">
                {gateSecurityStaff.map((staff) => (
                  <div className="ptm-list-row" key={staff.user_id}>
                    <div className="ptm-avatar-pastel"><Shield size={18} /></div>
                    <div className="ptm-list-main">
                      <div className="ptm-list-title">{staff.full_name} ({staff.user_id})</div>
                      <div className="ptm-list-sub tabular-nums">{staff.email}{staff.phone ? ` · ${staff.phone}` : ''}</div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}
