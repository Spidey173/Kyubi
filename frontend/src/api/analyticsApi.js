import { apiClient, normalizeApiError } from './client';

export async function getAnalyticsOverview(datasetId, versionId, params = {}, { signal } = {}) {
  try {
    const res = await apiClient.get(
      `/api/v1/datasets/${datasetId}/versions/${versionId}/analytics`,
      { params, signal },
    );
    return res.data;
  } catch (error) {
    throw normalizeApiError(error);
  }
}

export async function runAutoAnalysis(datasetId, versionId, payload = {}, { signal } = {}) {
  try {
    const res = await apiClient.post(
      `/api/v1/datasets/${datasetId}/versions/${versionId}/analytics/auto`,
      payload,
      { signal, timeout: 120000 },
    );
    return res.data;
  } catch (error) {
    throw normalizeApiError(error);
  }
}

export async function runNumericAnalysis(datasetId, versionId, payload = {}, { signal } = {}) {
  try {
    const res = await apiClient.post(
      `/api/v1/datasets/${datasetId}/versions/${versionId}/analytics/numeric`,
      payload,
      { signal, timeout: 120000 },
    );
    return res.data;
  } catch (error) {
    throw normalizeApiError(error);
  }
}

export async function runCategoricalAnalysis(datasetId, versionId, payload = {}, { signal } = {}) {
  try {
    const res = await apiClient.post(
      `/api/v1/datasets/${datasetId}/versions/${versionId}/analytics/categorical`,
      payload,
      { signal, timeout: 120000 },
    );
    return res.data;
  } catch (error) {
    throw normalizeApiError(error);
  }
}

export async function runGroupedAggregation(datasetId, versionId, payload, { signal } = {}) {
  try {
    const res = await apiClient.post(
      `/api/v1/datasets/${datasetId}/versions/${versionId}/analytics/aggregate`,
      payload,
      { signal, timeout: 120000 },
    );
    return res.data;
  } catch (error) {
    throw normalizeApiError(error);
  }
}

export async function runTrendAnalysis(datasetId, versionId, payload, { signal } = {}) {
  try {
    const res = await apiClient.post(
      `/api/v1/datasets/${datasetId}/versions/${versionId}/analytics/trend`,
      payload,
      { signal, timeout: 120000 },
    );
    return res.data;
  } catch (error) {
    throw normalizeApiError(error);
  }
}

export async function runCorrelationAnalysis(datasetId, versionId, payload = {}, { signal } = {}) {
  try {
    const res = await apiClient.post(
      `/api/v1/datasets/${datasetId}/versions/${versionId}/analytics/correlation`,
      payload,
      { signal, timeout: 120000 },
    );
    return res.data;
  } catch (error) {
    throw normalizeApiError(error);
  }
}

export async function runDistributionAnalysis(datasetId, versionId, payload, { signal } = {}) {
  try {
    const res = await apiClient.post(
      `/api/v1/datasets/${datasetId}/versions/${versionId}/analytics/distribution`,
      payload,
      { signal, timeout: 120000 },
    );
    return res.data;
  } catch (error) {
    throw normalizeApiError(error);
  }
}

export async function runOutlierAnalysis(datasetId, versionId, payload = {}, { signal } = {}) {
  try {
    const res = await apiClient.post(
      `/api/v1/datasets/${datasetId}/versions/${versionId}/analytics/outliers`,
      payload,
      { signal, timeout: 120000 },
    );
    return res.data;
  } catch (error) {
    throw normalizeApiError(error);
  }
}

export async function runRelationshipDiscovery(datasetId, versionId, payload = {}, { signal } = {}) {
  try {
    const res = await apiClient.post(
      `/api/v1/datasets/${datasetId}/versions/${versionId}/analytics/relationships`,
      payload,
      { signal, timeout: 120000 },
    );
    return res.data;
  } catch (error) {
    throw normalizeApiError(error);
  }
}

export async function listAnalyticsHistory(datasetId, params = {}, { signal } = {}) {
  try {
    const res = await apiClient.get(`/api/v1/datasets/${datasetId}/analytics/history`, {
      params,
      signal,
    });
    return res.data;
  } catch (error) {
    throw normalizeApiError(error);
  }
}

export async function getAnalysisResult(datasetId, analysisId, { signal } = {}) {
  try {
    const res = await apiClient.get(`/api/v1/datasets/${datasetId}/analytics/${analysisId}/result`, {
      signal,
    });
    return res.data;
  } catch (error) {
    throw normalizeApiError(error);
  }
}
