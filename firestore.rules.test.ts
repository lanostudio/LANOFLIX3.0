// Verification matrix of security rule rejections documented in security_spec.md
export const DIRTY_DOZEN_TEST_CASES = [
  { id: 1, path: '/users/owner1', op: 'get', auth: null, expected: 'PERMISSION_DENIED' },
  { id: 2, path: '/users/owner1', op: 'get', auth: { uid: 'owner1', email: 'lanostudio@gmail.com', email_verified: false }, expected: 'PERMISSION_DENIED' },
  { id: 3, path: '/users/owner1', op: 'create', auth: { uid: 'other', email: 'other@gmail.com', email_verified: true }, expected: 'PERMISSION_DENIED' },
  { id: 4, path: '/users', op: 'list', auth: { uid: 'owner1', email: 'lanostudio@gmail.com', email_verified: true }, expected: 'PERMISSION_DENIED' },
  { id: 5, path: '/users/owner1', op: 'create', payload: { ownerId: 'owner1', isAdmin: true }, expected: 'PERMISSION_DENIED' },
  { id: 6, path: '/users/owner1', op: 'create', payload: { ownerId: 'attacker' }, expected: 'PERMISSION_DENIED' },
  { id: 7, path: '/users/owner1', op: 'update', payload: { tgSession: 'x'.repeat(2000) }, expected: 'PERMISSION_DENIED' },
  { id: 8, path: '/users/owner1', op: 'update', payload: { ownerId: 'someone_else' }, expected: 'PERMISSION_DENIED' },
  { id: 9, path: '/users/owner1', op: 'update', payload: { updatedAt: 'client-time' }, expected: 'PERMISSION_DENIED' },
  { id: 10, path: '/users/owner1/progress/ep1', op: 'create', parentExists: false, expected: 'PERMISSION_DENIED' },
  { id: 11, path: '/users/owner1/progress/ep1', op: 'create', payload: { source: 'invalid', currentTime: -1 }, expected: 'PERMISSION_DENIED' },
  { id: 12, path: '/users/owner1/progress/ep1', op: 'create', payload: { title: 'a'.repeat(300) }, expected: 'PERMISSION_DENIED' },
] as const;
