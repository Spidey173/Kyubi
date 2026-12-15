import { apiClient, normalizeApiError } from './client';

export async function loginWithPassword(email, password) {
  try {
    const response = await apiClient.post('/api/v1/auth/login', { email, password });
    return response.data;
  } catch (error) {
    throw normalizeApiError(error);
  }
}

export async function registerAccount(email, fullName, password) {
  try {
    const response = await apiClient.post('/api/v1/auth/register', {
      email,
      full_name: fullName,
      password,
    });
    return response.data;
  } catch (error) {
    throw normalizeApiError(error);
  }
}

export async function fetchCurrentUser() {
  try {
    const response = await apiClient.get('/api/v1/auth/me');
    return response.data;
  } catch (error) {
    throw normalizeApiError(error);
  }
}
