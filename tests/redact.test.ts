import { describe, expect, it } from 'vitest'
import { describeAuthWait, redactSensitiveText } from '../src/runtime/redact.js'

describe('redactSensitiveText', () => {
  it('Безопасность пустых значений', () => {
    expect(redactSensitiveText(undefined)).toBe('')
    expect(redactSensitiveText(null)).toBe('')
    expect(redactSensitiveText('')).toBe('')
  })

  it('Маскируются одноразовые параметры учётных данных в URL авторизации OAuth, остальной контекст сохраняется', () => {
    const line = 'Open the following link to authenticate the ACP server:'
      + ' https://accounts.google.com/o/oauth2/v2/auth?response_type=code&client_id=1071.apps.googleusercontent.com'
      + '&redirect_uri=http%3A%2F%2F127.0.0.1%3A53391%2F&scope=a%20b&state=SEKRITSTATE'
      + '&access_type=offline&code_challenge=SEKRITCHALLENGE&code_challenge_method=S256'
    const redacted = redactSensitiveText(line)
    expect(redacted).not.toContain('SEKRITSTATE')
    expect(redacted).not.toContain('SEKRITCHALLENGE')
    // Несекретные параметры сохраняются, и диагностика остаётся полезной.
    expect(redacted).toContain('code_challenge=***')
    expect(redacted).toContain('client_id=1071.apps.googleusercontent.com')
    expect(redacted).toContain('redirect_uri=')
    expect(redacted).toContain('access_type=offline')
  })

  it('Маскируются имя и пароль в userinfo URL', () => {
    expect(redactSensitiveText('dial via http://alice:hunter2@127.0.0.1:7890 failed'))
      .toBe('dial via http://***@127.0.0.1:7890 failed')
  })

  it('Маскируются отдельные пары ключ-значение (фрагменты авторизации вне URL)', () => {
    expect(redactSensitiveText('state=SEKRITSTATE and code_challenge: SEKRITCHALLENGE'))
      .toBe('state=*** and code_challenge: ***')
  })

  it('Маскируется заголовок Bearer (может попасть в текст ошибок получения квоты)', () => {
    expect(redactSensitiveText('HTTP 401 for Authorization: Bearer ya29.test-token-abcdef123456'))
      .toBe('HTTP 401 for Authorization: Bearer ***')
    expect(redactSensitiveText('Bearer abc')).toBe('Bearer abc')
  })

  it('Текст, не связанный с учётными данными, не меняется', () => {
    const line = 'I1015 12:57:06 main.py:118] Starting AGY ACP Server...\n'
      + 'settings: path=C:\\Users\\x\\.gemini\\antigravity-acp\\settings.json status=missing'
    expect(redactSensitiveText(line)).toBe(line)
  })

  it('Чувствительные поля JSON и Python dict тоже маскируются, включая экранированные кавычки', () => {
    for (const input of ['{"access_token":"FAKE_TOKEN"}', "{'refresh_token': 'FAKE_TOKEN'}", '{"client_secret":"FAKE_TOKEN\\\"tail"}']) {
      expect(redactSensitiveText(input)).not.toContain('FAKE_TOKEN')
      expect(redactSensitiveText(input)).toContain('***')
    }
  })

  it('Реально наблюдённый образец строки stderr официальной стороны больше не раскрывает state/code_challenge', () => {
    const stderr = [
      'google\\api_core\\_python_version_support.py:232: FutureWarning: ...',
      'I1015 13:01:19 credential_manager.py:561] Credentials missing or invalid. Launching browser login flow...',
      'Open the following link to authenticate the ACP server:'
        + ' https://accounts.google.com/o/oauth2/v2/auth?client_id=1071.apps.googleusercontent.com'
        + '&redirect_uri=http%3A%2F%2F127.0.0.1%3A53391%2F&state=YNR7UsA2SsdJmKSLcfTF6oRZrfZIkL'
        + '&access_type=offline&prompt=consent&code_challenge=XRXkT6wFekKwDpzepX6Ep4njpkHgEpyvEGsH4S88lpE'
        + '&code_challenge_method=S256',
    ].join('\n')
    const redacted = redactSensitiveText(stderr)
    expect(redacted).not.toContain('YNR7UsA2SsdJmKSLcfTF6oRZrfZIkL')
    expect(redacted).not.toContain('XRXkT6wFekKwDpzepX6Ep4njpkHgEpyvEGsH4S88lpE')
    expect(redacted).toContain('Launching browser login flow')
  })
})

describe('describeAuthWait', () => {
  it('Распознаётся подсказка официальной стороны об ожидании входа и выдаётся действенный текст', () => {
    expect(describeAuthWait('Credentials missing or invalid. Launching browser login flow...'))
      .toContain('Завершите авторизацию в браузере')
  })

  it('Вне сценария входа возвращается undefined', () => {
    expect(describeAuthWait('Starting AGY ACP Server...')).toBeUndefined()
    expect(describeAuthWait('')).toBeUndefined()
    expect(describeAuthWait(undefined)).toBeUndefined()
  })
})
