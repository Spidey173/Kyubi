import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HomePage } from '../pages/HomePage';
import * as systemApi from '../api/systemApi';

vi.mock('../api/systemApi');

describe('HomePage', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('renders separate application health, database connectivity, and hierarchy without Delivery Roadmap', async () => {
    systemApi.fetchApiHealth.mockResolvedValue({
      status: 'ok',
      timestamp: '2026-12-20T00:00:00Z',
      application: {
        status: 'healthy',
        service: 'Universal CSV Analytics Platform',
        version: '0.1.0',
        environment: 'development',
      },
      database: {
        status: 'healthy',
        latency_ms: 2.34,
        detail: 'Database connection verified.',
      },
      storage: {
        status: 'healthy',
        detail: 'Local filesystem storage is writable and readable.',
        metadata: { backend: 'local' },
      },
    });
    systemApi.fetchSystemInfo.mockResolvedValue({
      active_phase: 1,
      storage_backend: 'local',
      hierarchy: ['Platform', 'Company / Workspace', 'Users & Projects'],
      roadmap: [
        { phase: 1, name: 'Project Foundation and Architecture', status: 'in_progress' },
        { phase: 2, name: 'Authentication and Multi-Tenant User Management', status: 'planned' },
      ],
    });

    render(<HomePage />);

    expect(await screen.findByText('Online')).toBeInTheDocument();
    expect(screen.getByText('2.34 ms')).toBeInTheDocument();
    expect(screen.getByText('local')).toBeInTheDocument();
    expect(screen.getByText('Company / Workspace')).toBeInTheDocument();
    expect(screen.queryByText('Delivery Roadmap')).not.toBeInTheDocument();
    expect(screen.queryByText('Project Foundation and Architecture')).not.toBeInTheDocument();
  });

  it('displays degraded database connectivity status separately while application remains online', async () => {
    systemApi.fetchApiHealth.mockResolvedValue({
      status: 'degraded',
      timestamp: '2026-12-20T00:00:00Z',
      application: {
        status: 'healthy',
        service: 'Universal CSV Analytics Platform',
        version: '0.1.0',
        environment: 'development',
      },
      database: {
        status: 'unhealthy',
        detail: 'Database connection probe failed.',
      },
      storage: {
        status: 'healthy',
        detail: 'Local filesystem storage is writable and readable.',
        metadata: { backend: 'local' },
      },
    });
    systemApi.fetchSystemInfo.mockResolvedValue({
      active_phase: 1,
      storage_backend: 'local',
      hierarchy: ['Platform'],
      roadmap: [{ phase: 1, name: 'Project Foundation and Architecture', status: 'in_progress' }],
    });

    render(<HomePage />);

    expect(await screen.findByText('Online')).toBeInTheDocument();
    expect(screen.getByText('unhealthy')).toBeInTheDocument();
    expect(screen.getByText('Database connection probe failed.')).toBeInTheDocument();
  });

  it('displays error banner and supports retrying when backend is unreachable', async () => {
    const user = userEvent.setup();
    systemApi.fetchApiHealth.mockRejectedValueOnce(new Error('Network down'));
    systemApi.fetchSystemInfo.mockRejectedValueOnce(new Error('Network down'));

    render(<HomePage />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Network down');

    systemApi.fetchApiHealth.mockResolvedValueOnce({
      status: 'ok',
      timestamp: '2026-12-20T00:00:00Z',
      application: {
        status: 'healthy',
        service: 'Universal CSV Analytics Platform',
        version: '0.1.0',
        environment: 'development',
      },
      database: { status: 'healthy', latency_ms: 1.1, detail: 'OK' },
      storage: { status: 'healthy', detail: 'OK', metadata: { backend: 'local' } },
    });
    systemApi.fetchSystemInfo.mockResolvedValueOnce({
      active_phase: 1,
      storage_backend: 'local',
      hierarchy: ['Platform'],
      roadmap: [{ phase: 1, name: 'Project Foundation and Architecture', status: 'in_progress' }],
    });

    await user.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
    expect(screen.getByText('Online')).toBeInTheDocument();
  });
});
