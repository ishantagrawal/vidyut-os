import React from 'react';
import { Printer } from 'lucide-react';
import { escapeHtml } from '../../utils/html';

export function buildDeanAuditPrintHtml({
  tenantName,
  selectedReportScope,
  reportClub,
  reportYear,
  fromDate,
  toDate,
  events,
  complaints,
  clubs,
  studentsCount,
}) {
  const filteredEvents = events.filter((ev) => {
    const matchYear = !reportYear || reportYear === 'All' || (ev.date || '').startsWith(reportYear);
    const matchClub = reportClub === 'All' || (ev.club_id || '').toUpperCase() === reportClub.toUpperCase();
    const matchFrom = !fromDate || (ev.date || '') >= fromDate;
    const matchTo = !toDate || (ev.date || '') <= toDate;
    return matchYear && matchClub && matchFrom && matchTo;
  });

  const eventRows = filteredEvents
    .map(
      (ev) => `
      <tr>
        <td><strong>${escapeHtml(ev.event_id || '-')}</strong><br/><small>${escapeHtml(ev.date || '-')}</small></td>
        <td><strong>${escapeHtml(ev.club_id)}</strong></td>
        <td><strong>${escapeHtml(ev.title)}</strong><br/><small>${escapeHtml(ev.description ? ev.description.slice(0, 90) + '...' : '')}</small></td>
        <td>${escapeHtml(ev.venue || '-')}<br/><small>${escapeHtml(ev.start_time || '')} - ${escapeHtml(ev.end_time || '')}</small></td>
        <td>${escapeHtml(ev.budget || 'Institute / Self')}</td>
        <td>${ev.rsvps?.length || 0} RSVPs</td>
        <td><strong>${escapeHtml(ev.status)}</strong></td>
      </tr>`
    )
    .join('');

  const complaintRows = complaints
    .slice(0, 100)
    .map(
      (c) => `
      <tr>
        <td><strong>${escapeHtml(c.ticket_id)}</strong><br/><small>${escapeHtml(c.created_at || '')}</small></td>
        <td>${escapeHtml(c.hostel_block || '-')}<br/><small>${escapeHtml(c.wing || '')} ${escapeHtml(c.room || '')}</small></td>
        <td>${escapeHtml(c.student_name || c.student_id || '-')}</td>
        <td>${escapeHtml(c.routed_to || c.category || '-')}</td>
        <td><strong>${escapeHtml(c.summary)}</strong><br/><small>${escapeHtml(c.staff_remark || 'Assigned')}</small></td>
        <td><strong>${escapeHtml(c.status)}</strong></td>
      </tr>`
    )
    .join('');

  return `
    <html>
      <head>
        <title>${escapeHtml(tenantName)} Dean Audit Report</title>
        <style>
          @page { size: A4 landscape; margin: 12mm; }
          body { font-family: Arial, sans-serif; color: #111827; }
          .hdr { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #002970; padding-bottom: 8px; margin-bottom: 14px; }
          h1 { margin: 0; font-size: 18px; color: #002970; }
          h3 { margin: 16px 0 6px 0; font-size: 14px; color: #002970; }
          p { margin: 2px 0; font-size: 11px; color: #4B5563; }
          table { width: 100%; border-collapse: collapse; font-size: 10.5px; margin-bottom: 16px; }
          th, td { border: 1px solid #CBD5E1; padding: 6px 8px; text-align: left; vertical-align: top; }
          th { background: #F1F5F9; color: #002970; font-weight: bold; }
        </style>
      </head>
      <body>
        <div class="hdr">
          <div>
            <h1>${escapeHtml(tenantName)} — OFFICE OF THE DEAN</h1>
            <p>Official Club Events, Hostel Grievance & Resident Audit Report • Generated via Vidyut OS</p>
          </div>
          <div style="text-align:right;">
            <p><strong>Scope:</strong> ${escapeHtml(selectedReportScope)} | <strong>Club Filter:</strong> ${escapeHtml(reportClub)} | <strong>Year:</strong> ${escapeHtml(reportYear)}</p>
            <p><strong>Active Clubs:</strong> ${clubs.length} | <strong>Hostel Residents:</strong> ${studentsCount} | <strong>Total Tickets:</strong> ${complaints.length}</p>
          </div>
        </div>

        ${
          selectedReportScope === 'All' || selectedReportScope === 'Events'
            ? `
            <h3>1. SAC Club Events & Requisitions (${filteredEvents.length} Records)</h3>
            <table>
              <thead>
                <tr>
                  <th>Event ID / Date</th>
                  <th>Club</th>
                  <th>Event Title & Summary</th>
                  <th>Venue & Time</th>
                  <th>Budget / Source</th>
                  <th>Attendance</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>${eventRows || '<tr><td colspan="7">No events match the selected filters.</td></tr>'}</tbody>
            </table>`
            : ''
        }

        ${
          selectedReportScope === 'All' || selectedReportScope === 'Grievances'
            ? `
            <h3>2. Campus-Wide Hostel Maintenance Grievances (${complaints.length} Total)</h3>
            <table>
              <thead>
                <tr>
                  <th>Ticket / Date</th>
                  <th>Bhawan / Room</th>
                  <th>Resident</th>
                  <th>Routed Wing</th>
                  <th>Issue Summary & Remark</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>${complaintRows || '<tr><td colspan="6">No complaints logged.</td></tr>'}</tbody>
            </table>`
            : ''
        }
        <script>window.onload = () => { window.print(); };</script>
      </body>
    </html>
  `;
}

export default function DeanAuditReportsView({
  setPage,
  selectedReportScope,
  setPdfScope,
  reportScopes,
  showCampusLife,
  showGrievances,
  reportClub,
  setReportClub,
  clubs,
  reportYear,
  setReportYear,
  reportYears,
  fromDate,
  setFromDate,
  toDate,
  setToDate,
  tenantName,
  events,
  complaints,
  studentsCount,
  institutionEmailDomain,
}) {
  // Print-Ready Landscape PDF Audit Generator
  const handleGenerateAuditPdf = () => {
    const win = window.open('', '_blank');
    if (!win) return;
    win.document.write(buildDeanAuditPrintHtml({
      tenantName,
      selectedReportScope,
      reportClub,
      reportYear,
      fromDate,
      toDate,
      events,
      complaints,
      clubs,
      studentsCount,
    }));
    win.document.close();
  };

  return (
    <div>
      <div className="ptm-drill-header">
        <button className="ptm-back-btn" onClick={() => setPage('home')}>←</button>
        <h1 className="ptm-page-title">Institute Audit Reports & Landscape PDF Export</h1>
        <p className="ptm-page-sub">Filter enabled campus features and date ranges to generate official print-ready reports.</p>
      </div>

      <div className="ptm-card">
        <div className="ptm-grid-2 ptm-report-filters" style={{ marginBottom: '12px' }}>
          <div>
            <label className="ptm-label">Report Scope</label>
            <select className="ptm-input" value={selectedReportScope} onChange={(e) => setPdfScope(e.target.value)}>
              {reportScopes.map((scope) => <option key={scope.id} value={scope.id}>{scope.label}</option>)}
            </select>
          </div>
          {showCampusLife && <div>
            <label className="ptm-label">Filter by Club</label>
            <select className="ptm-input" value={reportClub} onChange={(e) => setReportClub(e.target.value)}>
              <option value="All">All clubs</option>
              {clubs.map((c) => (
                <option key={c.club_id} value={c.club_id}>
                  {c.name} ({c.club_id})
                </option>
              ))}
            </select>
          </div>}
          {showCampusLife && <div>
            <label className="ptm-label">Filter by Year</label>
            <select className="ptm-input" value={reportYear} onChange={(e) => setReportYear(e.target.value)}>
              <option value="All">All years</option>
              {reportYears.map((year) => <option key={year} value={year}>{year}</option>)}
            </select>
          </div>}
        </div>

        <div className="ptm-grid-2" style={{ marginBottom: '14px' }}>
          <div>
            <label className="ptm-label">From Date (Optional)</label>
            <input type="date" className="ptm-input" value={fromDate} onChange={(e) => setFromDate(e.target.value)} />
          </div>
          <div>
            <label className="ptm-label">To Date (Optional)</label>
            <input type="date" className="ptm-input" value={toDate} onChange={(e) => setToDate(e.target.value)} />
          </div>
        </div>

        <button className="ptm-btn-primary" onClick={handleGenerateAuditPdf} style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
          <Printer size={16} /> Generate &amp; Print Landscape Audit PDF
        </button>
      </div>

      <div className="ptm-card">
        <div className="ptm-section-title">Live Campus Telemetry Summary</div>
        <div className="ptm-list">
          <div className="ptm-list-row">
            <div className="ptm-list-main">
              <div className="ptm-list-title">Verified Students Onboarded</div>
              <div className="ptm-list-sub">{studentsCount} Active Student Profiles{institutionEmailDomain ? ` (@${institutionEmailDomain})` : ''}</div>
            </div>
          </div>
          {showGrievances && <div className="ptm-list-row">
            <div className="ptm-list-main">
              <div className="ptm-list-title">Hostel Maintenance Grievances</div>
              <div className="ptm-list-sub">{complaints.length} Total Tickets Logged Across 9 Bhawans</div>
            </div>
          </div>}
          {showCampusLife && <div className="ptm-list-row">
            <div className="ptm-list-main">
              <div className="ptm-list-title">Official SAC Clubs & Events</div>
              <div className="ptm-list-sub">{clubs.length} Clubs • {events.length} Events Managed</div>
            </div>
          </div>}
        </div>
      </div>
    </div>
  );
}
