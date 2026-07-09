const DEVICE_ID_KEY = 'vision_monitor_device_id'

export const LOCAL_ACCOUNTS = {
  'admin@gmail.com': {
    id: 'admin',
    email: 'admin@gmail.com',
    username: 'admin',
    displayName: 'Admin',
    role: 'admin',
    password: 'Test@123',
    backendUsername: 'admin@gmail.com',
  },
  'user@gmail.com': {
    id: 'user',
    email: 'user@gmail.com',
    username: 'user',
    displayName: 'User',
    role: 'user',
    password: 'Test@123',
    backendUsername: 'user@gmail.com',
  },
  'user1@gmail.com': {
    id: 'user1',
    email: 'user1@gmail.com',
    username: 'user1',
    displayName: 'User 1',
    role: 'user',
    password: 'Test@123',
    backendUsername: 'user1',
  },
  'user2@gmail.com': {
    id: 'user2',
    email: 'user2@gmail.com',
    username: 'user2',
    displayName: 'User 2',
    role: 'user',
    password: 'Test@123',
    backendUsername: 'user2',
  },
  'user3@gmail.com': {
    id: 'user3',
    email: 'user3@gmail.com',
    username: 'user3',
    displayName: 'User 3',
    role: 'user',
    password: 'Test@123',
    backendUsername: 'user3',
  },
}

export function getOrCreateDeviceId() {
  let id = localStorage.getItem(DEVICE_ID_KEY)
  if (!id) {
    const uuid = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`
    id = `device-${uuid}`
    localStorage.setItem(DEVICE_ID_KEY, id)
  }
  return id
}

function base64Url(value) {
  return btoa(JSON.stringify(value))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
}

export function createLocalToken(user, deviceId) {
  const header = { alg: 'none', typ: 'JWT' }
  const payload = {
    sub: user.id,
    email: user.email,
    role: user.role,
    device_id: deviceId,
    iat: Math.floor(Date.now() / 1000),
  }
  return `${base64Url(header)}.${base64Url(payload)}.local`
}

export function buildSessionUser(account, backendUser) {
  const deviceId = getOrCreateDeviceId()
  const deviceShort = deviceId.replace('device-', '').slice(0, 8)
  const user = {
    ...backendUser,
    id: account.id,
    email: account.email,
    username: account.username,
    displayName: backendUser?.display_name || account.displayName,
    display_name: backendUser?.display_name || null,
    role: account.role,
    deviceId,
    deviceShort,
    sessionName: `${backendUser?.display_name || account.displayName} (${deviceShort})`,
  }
  return {
    ...user,
    token: createLocalToken(user, deviceId),
  }
}
