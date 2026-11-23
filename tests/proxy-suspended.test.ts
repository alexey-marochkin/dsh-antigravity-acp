/** Распознавание «аккаунт отключён» вышестоящей стороной: нельзя путать с обычным 403. */
import { describe, expect, it } from 'vitest'
import { isAccountSuspended } from '../src/proxy/adapter.js'

describe('Распознавание отключения аккаунта вышестоящей стороной', () => {
  it('Распознаётся исходная фраза Google об отключении (без учёта регистра)', () => {
    const body = '{"error":{"code":403,"message":"This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.","status":"PERMISSION_DENIED"}}'
    expect(isAccountSuspended(body)).toBe(true)
    expect(isAccountSuspended(body.toUpperCase())).toBe(true)
  })

  it('Обычный 403 и пустое тело ответа не вызывают ложного срабатывания', () => {
    expect(isAccountSuspended('{"error":{"code":403,"message":"Permission denied"}}')).toBe(false)
    expect(isAccountSuspended('')).toBe(false)
  })
})
