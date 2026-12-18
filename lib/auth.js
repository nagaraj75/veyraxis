const ROLES = {
  process_owner: {
    label: 'Business Process Owner',
    permissions: ['run:execute', 'run:approve', 'workflow:edit', 'workflow:publish', 'audit:read']
  },
  workflow_designer: {
    label: 'Workflow Designer',
    permissions: ['run:execute', 'workflow:edit', 'audit:read']
  },
  agent_engineer: {
    label: 'AI / Agent Engineer',
    permissions: ['agent:manage', 'audit:read']
  },
  risk_compliance: {
    label: 'Risk & Compliance',
    permissions: ['run:approve', 'workflow:publish', 'policy:manage', 'audit:read']
  },
  operations: {
    label: 'Operations / Support',
    permissions: ['run:execute', 'run:approve', 'audit:read']
  },
  executive: {
    label: 'Executive Sponsor',
    permissions: ['audit:read']
  }
};

const USERS = [
  { id: 'a.okafor@ops', name: 'A. Okafor', role: 'operations' },
  { id: 'm.chen@corp', name: 'M. Chen', role: 'process_owner' },
  { id: 'l.patel@corp', name: 'L. Patel', role: 'workflow_designer' },
  { id: 'd.kim@corp', name: 'D. Kim', role: 'agent_engineer' },
  { id: 'r.alvarez@corp', name: 'R. Alvarez', role: 'risk_compliance' },
  { id: 's.wright@corp', name: 'S. Wright', role: 'executive' }
];

function getUser(userId) {
  const u = USERS.find(x => x.id === userId) || USERS[0];
  const roleInfo = ROLES[u.role] || { label: u.role, permissions: [] };
  return {
    ...u,
    roleLabel: roleInfo.label,
    permissions: roleInfo.permissions
  };
}

function hasPermission(user, perm) {
  return Array.isArray(user && user.permissions) && user.permissions.includes(perm);
}

module.exports = {
  ROLES,
  USERS,
  getUser,
  hasPermission
};
