import { apiClient, downloadBinary, normalizeApiError } from './client';

export async function previewDatasetExport(datasetId, payload, { signal } = {}) {
  try {
    const res = await apiClient.post(`/api/v1/datasets/${datasetId}/exports/preview`, payload, {
      signal,
      timeout: 60000,
    });
    return res.data;
  } catch (error) {
    throw normalizeApiError(error);
  }
}

export async function createDatasetExport(datasetId, payload) {
  try {
    const res = await apiClient.post(`/api/v1/datasets/${datasetId}/exports`, payload, {
      timeout: 120000,
    });
    return res.data;
  } catch (error) {
    throw normalizeApiError(error);
  }
}

export async function createDashboardExport(dashboardId, payload) {
  try {
    const res = await apiClient.post(`/api/v1/dashboards/${dashboardId}/exports`, payload, {
      timeout: 120000,
    });
    return res.data;
  } catch (error) {
    throw normalizeApiError(error);
  }
}

export async function getExportJob(exportId, { signal } = {}) {
  try {
    const res = await apiClient.get(`/api/v1/exports/${exportId}`, { signal });
    return res.data;
  } catch (error) {
    throw normalizeApiError(error);
  }
}

export async function downloadExportArtifact(exportId, { signal } = {}) {
  return downloadBinary(`/api/v1/exports/${exportId}/download`, {
    signal,
    timeout: 180000,
  });
}

export async function cancelExportJob(exportId) {
  try {
    const res = await apiClient.post(`/api/v1/exports/${exportId}/cancel`);
    return res.data;
  } catch (error) {
    throw normalizeApiError(error);
  }
}

export async function listProjectExports(projectId, params = {}, { signal } = {}) {
  try {
    const res = await apiClient.get(`/api/v1/projects/${projectId}/exports`, { params, signal });
    return res.data;
  } catch (error) {
    throw normalizeApiError(error);
  }
}

export async function cleanupExpiredExports(projectId) {
  try {
    const res = await apiClient.post(`/api/v1/projects/${projectId}/exports/cleanup-expired`);
    return res.data;
  } catch (error) {
    throw normalizeApiError(error);
  }
}

export async function listReportAuditEvents(projectId, params = {}, { signal } = {}) {
  try {
    const res = await apiClient.get(`/api/v1/projects/${projectId}/report-audit-events`, {
      params,
      signal,
    });
    return res.data;
  } catch (error) {
    throw normalizeApiError(error);
  }
}
