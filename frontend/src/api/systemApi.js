import { apiClient, normalizeApiError } from './client';

export async function fetchApiHealth({ signal } = {}) {
  try {
    const response = await apiClient.get('/api/v1/health', { signal });
    return response.data;
  } catch (error) {
    throw normalizeApiError(error);
  }
}

export async function fetchSystemInfo({ signal } = {}) {
  try {
    const response = await apiClient.get('/api/v1/system/info', { signal });
    return response.data;
  } catch (error) {
    throw normalizeApiError(error);
  }
}
