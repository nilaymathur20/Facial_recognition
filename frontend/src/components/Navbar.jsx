/**
 * Navbar.jsx - Sticky top navigation with tab routing and live status.
 */

import StatusBadge from './StatusBadge'

const TABS = [
  { id: 'monitor',  label: 'Live Monitor'      },
  { id: 'clusters', label: 'Cluster Workspace' },
  { id: 'upload',   label: 'Upload'            },
  { id: 'history',  label: 'History'           },
]

export default function Navbar({ activeTab, onTabChange, monitorRunning, userRole, onLogout }) {
  const visibleTabs = userRole === 'admin' ? TABS : TABS.filter(t => t.id === 'monitor')
  return (
    <nav className="navbar" role="navigation" aria-label="Main navigation">
      <div className="container navbar-inner">

        {/* Brand */}
        <a href="#" className="navbar-brand" onClick={e => e.preventDefault()}>
          <div className="navbar-brand-icon" aria-hidden="true">VM</div>
          <span className="navbar-brand-name">Vision Monitor</span>
        </a>

        {/* Tabs */}
        <div className="navbar-tabs" role="tablist">
          {visibleTabs.map(tab => (
            <button
              key={tab.id}
              id={`nav-tab-${tab.id}`}
              role="tab"
              aria-selected={activeTab === tab.id}
              className={`nav-tab ${activeTab === tab.id ? 'active' : ''}`}
              onClick={() => onTabChange(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* Live status pill */}
        <div className="navbar-status" style={{ display: 'flex', gap: '1rem', alignItems: 'center' }}>
          <StatusBadge running={monitorRunning} />
          
          <button 
            onClick={onLogout} 
            className="btn btn-ghost btn-sm"
            style={{ marginLeft: '1rem' }}
          >
            Logout
          </button>
        </div>
      </div>
    </nav>
  )
}
